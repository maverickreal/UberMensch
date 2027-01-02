import './style.css';

declare global {
  interface Window {
    onYouTubeIframeAPIReady?: () => void;
    YT?: any;
  }
}

type YtEvent =
  | { type: 'ready' }
  | { type: 'state'; state: number }
  | { type: 'error'; code: number | string; detail?: string };

type YtCommand =
  | { cmd: 'load'; videoId: string; autoplay: boolean }
  | { cmd: 'play' | 'pause' | 'stop' }
  | { cmd: 'volume'; value: number };

/**
 * The packaged Tauri WebView can have a non-HTTP origin. YouTube's embedded
 * player needs a normal HTTP referrer, so desktop builds load a tiny player
 * document from a loopback-only Rust server. Browser builds use their current
 * HTTP(S) origin. Only this player frame changes origin; the app shell does not.
 */
class YouTubeBridge {
  public isReady = false;
  private started = false;
  private frame: HTMLIFrameElement | null = null;
  private origin = '';
  private token = '';
  private readyTimeout: number | null = null;
  private messageListenerRegistered = false;

  constructor(private readonly onEvent: (event: YtEvent) => void) {}

  private async resolvePlayerBase(): Promise<string | null> {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const port = await invoke<number>('player_port');
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return null;
        }
        return `http://127.0.0.1:${port}/`;
      } catch (error) {
        console.error('Could not start the packaged YouTube player endpoint:', error);
        return null;
      }
    }

    if (location.protocol === 'http:' || location.protocol === 'https:') {
      const baseUrl = new URL('.', `${location.origin}${location.pathname}`);
      if (baseUrl.origin !== location.origin || (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:')) {
        return null;
      }
      return baseUrl.href.endsWith('/') ? baseUrl.href : `${baseUrl.href}/`;
    }
    return null;
  }

  public async init(container: HTMLElement): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.isReady = false;

    const base = await this.resolvePlayerBase();
    if (!base) {
      this.started = false;
      this.onEvent({ type: 'error', code: 'endpoint' });
      return;
    }

    this.origin = new URL(base).origin;
    const tokenBytes = new Uint32Array(4);
    crypto.getRandomValues(tokenBytes);
    this.token = Array.from(tokenBytes, value => value.toString(16)).join('');

    if (!this.messageListenerRegistered) {
      window.addEventListener('message', (event: MessageEvent) => {
        if (event.source !== this.frame?.contentWindow) return;
        if (event.origin !== this.origin) return;
        const data = event.data as (YtEvent & { token?: string }) | undefined;
        if (!data || typeof data.type !== 'string' || data.token !== this.token) return;

        if (data.type === 'ready') {
          this.isReady = true;
          if (this.readyTimeout !== null) {
            window.clearTimeout(this.readyTimeout);
            this.readyTimeout = null;
          }
        } else if (data.type === 'error' && !this.isReady) {
          this.started = false;
          if (this.readyTimeout !== null) {
            window.clearTimeout(this.readyTimeout);
            this.readyTimeout = null;
          }
        }
        this.onEvent(data);
      });
      this.messageListenerRegistered = true;
    }

    const frameUrl = new URL('yt-player.html', base);
    if (frameUrl.origin !== this.origin || (frameUrl.protocol !== 'http:' && frameUrl.protocol !== 'https:')) {
      this.started = false;
      this.onEvent({ type: 'error', code: 'endpoint' });
      return;
    }
    frameUrl.searchParams.set('token', this.token);

    const frame = document.createElement('iframe');
    frame.src = frameUrl.href;
    frame.title = 'UberMensch YouTube audio player';
    frame.allow = 'autoplay; encrypted-media; picture-in-picture';
    frame.allowFullscreen = true;
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    frame.style.cssText = 'display:block;width:200px;height:200px;border:0;';
    container.replaceChildren(frame);
    this.frame = frame;

    this.readyTimeout = window.setTimeout(() => {
      if (!this.isReady) {
        this.started = false;
        this.readyTimeout = null;
        this.onEvent({ type: 'error', code: 'timeout' });
      }
    }, 15000);
  }

  public send(command: YtCommand): void {
    if (!this.isReady || !this.frame?.contentWindow) return;
    this.frame.contentWindow.postMessage(
      { ...command, __ubermensch: true, token: this.token },
      this.origin,
    );
  }
}

// Helper to open URLs in default browser across both Tauri desktop and Web
async function openExternalUrl(url: string, e?: Event): Promise<void> {
  if (e) {
    e.preventDefault();
  }
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
      return;
    }
  } catch (err) {
    console.warn('Tauri opener unavailable, falling back to window.open:', err);
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

type TimerPhase = 'work' | 'break';

interface ProtocolConfig {
  workMinutes: number;
  breakMinutes: number;
  totalCycles: number;
}

// Metadata only. Audio bytes live in a separate `track_data` store as Blobs so
// startup never pulls every imported track into memory.
interface StoredTrack {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: number;
}

interface StoredTrackData {
  id: string;
  blob: Blob;
}

// Shape persisted by versions <= 3, which kept audio bytes inline in `tracks`.
interface LegacyStoredTrack {
  id: string;
  name?: string;
  type?: string;
  size?: number;
  createdAt?: number;
  buffer?: ArrayBuffer;
  blob?: Blob;
}

interface YouTubeStream {
  id: string;
  videoId: string;
  url: string;
  title: string;
  author: string;
  thumbnailUrl: string;
  createdAt: number;
}

function toStorageError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string' && error.length > 0) return new Error(error);
  return new Error(fallback);
}

function forceReflow(element: HTMLElement): number {
  return element.offsetWidth;
}

// Unified IndexedDB Layer
class AppStorage {
  private readonly dbName = 'UberMenschAudioDB';
  private readonly dbVersion = 4;
  private db: IDBDatabase | null = null;

  public async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);

      request.onupgradeneeded = () => {
        const db = request.result;
        const tx = request.transaction;
        if (!db.objectStoreNames.contains('tracks')) {
          db.createObjectStore('tracks', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('youtube_streams')) {
          db.createObjectStore('youtube_streams', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('track_data')) {
          db.createObjectStore('track_data', { keyPath: 'id' });
        }
        if (tx) this.migrateInlineTrackAudio(tx);
      };

      request.onsuccess = () => {
        this.db = request.result;
        resolve();
      };

      request.onerror = () => reject(toStorageError(request.error, 'Failed to open IndexedDB'));
    });
  }

  /**
   * Move audio bytes out of the `tracks` metadata store into `track_data`.
   * Older versions stored ArrayBuffers inline, so every read of `tracks`
   * (including the startup getAll) materialized all audio in the JS heap.
   */
  private migrateInlineTrackAudio(tx: IDBTransaction): void {
    const tracks = tx.objectStore('tracks');
    const data = tx.objectStore('track_data');
    const cursorRequest = tracks.openCursor();

    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;

      const record = cursor.value as LegacyStoredTrack;
      if (record.buffer || record.blob) {
        const type = record.type || 'audio/mpeg';
        const blob = record.blob ?? new Blob([record.buffer!], { type });
        data.put({ id: record.id, blob } satisfies StoredTrackData);
        const metadata: StoredTrack = {
          id: record.id,
          name: record.name || 'Untitled',
          type,
          size: record.size ?? blob.size,
          createdAt: record.createdAt ?? Date.now(),
        };
        cursor.update(metadata);
      }
      cursor.continue();
    };
  }

  public async saveTrack(file: File): Promise<StoredTrack> {
    const id = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const track: StoredTrack = {
      id,
      name: file.name,
      type: file.type || 'audio/mpeg',
      size: file.size,
      createdAt: Date.now(),
    };

    // Store the File/Blob handle directly; IndexedDB keeps its bytes on disk
    // instead of copying the whole file through an ArrayBuffer in memory.
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction(['tracks', 'track_data'], 'readwrite');
      tx.objectStore('tracks').add(track);
      tx.objectStore('track_data').put({ id, blob: file } satisfies StoredTrackData);
      tx.oncomplete = () => resolve(track);
      tx.onerror = () => reject(toStorageError(tx.error, 'Failed to save track'));
      tx.onabort = () => reject(toStorageError(tx.error, 'Saving track aborted'));
    });
  }

  public async getAllTracks(): Promise<StoredTrack[]> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction('tracks', 'readonly');
      const store = tx.objectStore('tracks');
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(toStorageError(request.error, 'Failed to read tracks'));
    });
  }

  public async getTrackBlob(id: string): Promise<Blob | null> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction('track_data', 'readonly');
      const request = tx.objectStore('track_data').get(id);
      request.onsuccess = () => {
        const record = request.result as StoredTrackData | undefined;
        resolve(record?.blob ?? null);
      };
      request.onerror = () => reject(toStorageError(request.error, 'Failed to read track audio'));
    });
  }

  public async deleteTrack(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction(['tracks', 'track_data'], 'readwrite');
      tx.objectStore('tracks').delete(id);
      tx.objectStore('track_data').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(toStorageError(tx.error, 'Failed to delete track'));
      tx.onabort = () => reject(toStorageError(tx.error, 'Deleting track aborted'));
    });
  }

  public async saveYouTubeStream(stream: YouTubeStream): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction('youtube_streams', 'readwrite');
      const store = tx.objectStore('youtube_streams');
      store.put(stream);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(toStorageError(tx.error, 'Failed to save YouTube stream'));
    });
  }

  public async getAllYouTubeStreams(): Promise<YouTubeStream[]> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction('youtube_streams', 'readonly');
      const store = tx.objectStore('youtube_streams');
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(toStorageError(request.error, 'Failed to read YouTube streams'));
    });
  }

  public async deleteYouTubeStream(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not initialized'));
      const tx = this.db.transaction('youtube_streams', 'readwrite');
      const store = tx.objectStore('youtube_streams');
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(toStorageError(tx.error, 'Failed to delete YouTube stream'));
    });
  }
}

class FocusApp {
  private readonly config: ProtocolConfig = {
    workMinutes: 90,
    breakMinutes: 20,
    totalCycles: 3,
  };

  private currentPhase: TimerPhase = 'work';
  private currentCycle: number = 1;
  private secondsRemaining: number = 90 * 60;
  private totalPhaseSeconds: number = 90 * 60;
  private timerInterval: number | null = null;
  private isRunning: boolean = false;
  
  private phaseEndTime: number | null = null;
  private pausedRemainingMs: number | null = null;
  private isEditingTimer: boolean = false;
  private timerEditInput: HTMLInputElement | null = null;

  // Phase-change alerting
  private audioCtx: AudioContext | null = null;
  private audioDelayTimeout: number | null = null;
  private nudgeTimeout: number | null = null;
  private bannerActive: boolean = false;

  private audioMode: 'local' | 'youtube' = 'local';
  private isMediaPlaying: boolean = false;
  private readonly appStorage = new AppStorage();
  
  private tracks: StoredTrack[] = [];
  private activeTrackUrl: string | null = null;

  private ytStreams: YouTubeStream[] = [];
  private activeYtStream: YouTubeStream | null = null;
  private readonly yt = new YouTubeBridge((event) => this.handleYtEvent(event));
  private pendingYtPlay: boolean = false;

  // DOM Elements - Navigation & Header
  private readonly ghRepoLink = document.getElementById('ghRepoLink') as HTMLAnchorElement | null;
  private readonly themeToggleBtn = document.getElementById('themeToggleBtn') as HTMLButtonElement;
  private readonly themeIcon = document.getElementById('themeIcon') as HTMLSpanElement;

  // DOM Elements - Timer
  private readonly timerDisplay = document.getElementById('timerDisplay') as HTMLDivElement;
  private readonly phaseBadge = document.getElementById('phaseBadge') as HTMLSpanElement;
  private readonly cycleTracker = document.getElementById('cycleTracker') as HTMLSpanElement;
  private readonly progressBar = document.getElementById('progressBar') as HTMLDivElement;
  private readonly startPauseBtn = document.getElementById('startPauseBtn') as HTMLButtonElement;
  private readonly skipBtn = document.getElementById('skipBtn') as HTMLButtonElement;
  private readonly resetBtn = document.getElementById('resetBtn') as HTMLButtonElement;
  private readonly timerCard = document.getElementById('timerCard') as HTMLDivElement;

  // Phase-change banner
  private readonly phaseBanner = document.getElementById('phaseBanner') as HTMLDivElement;
  private readonly phaseBannerIcon = document.getElementById('phaseBannerIcon') as HTMLSpanElement;
  private readonly phaseBannerTitle = document.getElementById('phaseBannerTitle') as HTMLParagraphElement;
  private readonly phaseBannerBody = document.getElementById('phaseBannerBody') as HTMLParagraphElement;
  private readonly phaseBannerDismiss = document.getElementById('phaseBannerDismiss') as HTMLButtonElement;

  private readonly workInput = document.getElementById('workDurationInput') as HTMLInputElement;
  private readonly breakInput = document.getElementById('breakDurationInput') as HTMLInputElement;
  private readonly cyclesInput = document.getElementById('cyclesInput') as HTMLInputElement;

  // Audio Controls
  private readonly localAudio = document.getElementById('localAudioPlayer') as HTMLAudioElement;
  private readonly autoPlayCheck = document.getElementById('autoPlayAudio') as HTMLInputElement;
  private readonly volumeSlider = document.getElementById('volumeSlider') as HTMLInputElement;
  private readonly sourceLocalBtn = document.getElementById('sourceLocalBtn') as HTMLButtonElement;
  private readonly sourceYtBtn = document.getElementById('sourceYtBtn') as HTMLButtonElement;
  private readonly ytTabDot = document.getElementById('ytTabDot') as HTMLSpanElement;
  private readonly ytApiBannerText = document.getElementById('ytApiBannerText') as HTMLSpanElement;
  private readonly localAudioContainer = document.getElementById('localAudioContainer') as HTMLDivElement;
  private readonly ytInputContainer = document.getElementById('ytInputContainer') as HTMLDivElement;
  private readonly ytApiBanner = document.getElementById('ytApiBanner') as HTMLDivElement;
  private readonly ytPlayerContainer = document.getElementById('ytPlayerContainer') as HTMLDivElement;

  // Local Tracks UI
  private readonly audioTrackSelect = document.getElementById('audioTrackSelect') as HTMLSelectElement;
  private readonly audioFileInput = document.getElementById('audioFileInput') as HTMLInputElement;
  private readonly deleteTrackBtn = document.getElementById('deleteTrackBtn') as HTMLButtonElement;
  private readonly audioFileMeta = document.getElementById('audioFileMeta') as HTMLParagraphElement;
  private readonly importBtnLabel = document.getElementById('importBtnLabel') as HTMLLabelElement;
  private readonly importSpinner = document.getElementById('importSpinner') as unknown as SVGElement;
  private readonly importBtnText = document.getElementById('importBtnText') as HTMLSpanElement;

  // YouTube UI
  private readonly ytUrlInput = document.getElementById('ytUrlInput') as HTMLInputElement;
  private readonly addYtBtn = document.getElementById('addYtBtn') as HTMLButtonElement;
  private readonly ytSaveSpinner = document.getElementById('ytSaveSpinner') as unknown as SVGElement;
  private readonly addYtBtnText = document.getElementById('addYtBtnText') as HTMLSpanElement;
  private readonly ytStreamSelect = document.getElementById('ytStreamSelect') as HTMLSelectElement;
  private readonly deleteYtBtn = document.getElementById('deleteYtBtn') as HTMLButtonElement;
  private readonly ytInfoCard = document.getElementById('ytInfoCard') as HTMLDivElement;
  private readonly ytThumb = document.getElementById('ytThumb') as HTMLImageElement;
  private readonly ytTitle = document.getElementById('ytTitle') as HTMLHeadingElement;
  private readonly ytAuthor = document.getElementById('ytAuthor') as HTMLParagraphElement;
  private readonly ytIdTag = document.getElementById('ytIdTag') as HTMLSpanElement;
  private readonly ytExternalLink = document.getElementById('ytExternalLink') as HTMLAnchorElement;

  // Media Toolbar Elements
  private readonly mediaPrevBtn = document.getElementById('mediaPrevBtn') as HTMLButtonElement;
  private readonly mediaNextBtn = document.getElementById('mediaNextBtn') as HTMLButtonElement;
  private readonly mediaPlayPauseBtn = document.getElementById('mediaPlayPauseBtn') as HTMLButtonElement;
  private readonly mediaStopBtn = document.getElementById('mediaStopBtn') as HTMLButtonElement;
  private readonly mediaPlayIcon = document.getElementById('mediaPlayIcon') as unknown as SVGElement;
  private readonly mediaPauseIcon = document.getElementById('mediaPauseIcon') as unknown as SVGElement;
  private readonly mediaPlayingStatus = document.getElementById('mediaPlayingStatus') as HTMLSpanElement;

  constructor() {
    this.initTheme();
    this.initEventListeners();
    this.applyConfig();
  }

  public start(): Promise<void> {
    return this.initStorageAndMedia();
  }

  private initTheme(): void {
    const isDark = localStorage.getItem('theme') !== 'light';
    if (isDark) {
      document.documentElement.classList.add('dark');
      this.themeIcon.innerText = '☀️';
    } else {
      document.documentElement.classList.remove('dark');
      this.themeIcon.innerText = '🌙';
    }
  }

  private toggleTheme(): void {
    const isCurrentlyDark = document.documentElement.classList.contains('dark');
    if (isCurrentlyDark) {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('theme', 'light');
      this.themeIcon.innerText = '🌙';
    } else {
      document.documentElement.classList.add('dark');
      localStorage.setItem('theme', 'dark');
      this.themeIcon.innerText = '☀️';
    }
  }

  private initEventListeners(): void {
    // External Link Routing
    if (this.ghRepoLink) {
      this.ghRepoLink.addEventListener('click', (e) => {
        void openExternalUrl('https://github.com/maverickreal/UberMensch/', e);
      });
    }

    if (this.ytExternalLink) {
      this.ytExternalLink.addEventListener('click', (e) => {
        if (this.activeYtStream) {
          void openExternalUrl(this.activeYtStream.url, e);
        }
      });
    }

    this.themeToggleBtn.addEventListener('click', () => this.toggleTheme());
    this.startPauseBtn.addEventListener('click', () => this.toggleTimer());
    this.resetBtn.addEventListener('click', () => this.resetTimer());
    this.skipBtn.addEventListener('click', () => this.skipPhase());
    this.phaseBannerDismiss.addEventListener('click', () => this.hideBanner());

    this.timerDisplay.addEventListener('click', () => this.beginTimerEdit());
    this.timerDisplay.addEventListener('keydown', (e) => {
      if (e.target !== this.timerDisplay) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.beginTimerEdit();
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (this.isRunning) {
        e.preventDefault();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.isRunning && this.phaseEndTime !== null) {
        this.tick();
      }
    });

    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const target = e.currentTarget as HTMLElement;
        const preset = target.dataset.preset;
        if (preset === 'huberman') this.setProtocol(90, 20, 3);
        if (preset === 'pomodoro') this.setProtocol(25, 5, 4);
        if (preset === '5217') this.setProtocol(52, 17, 3);
      });
    });

    const onConfigChange = () => this.handleConfigEdit();

    this.workInput.addEventListener('change', onConfigChange);
    this.breakInput.addEventListener('change', onConfigChange);
    this.cyclesInput.addEventListener('change', onConfigChange);

    this.sourceLocalBtn.addEventListener('click', () => this.switchAudioSource('local'));
    this.sourceYtBtn.addEventListener('click', () => this.switchAudioSource('youtube'));
    this.volumeSlider.addEventListener('input', () => this.handleVolumeChange());

    this.audioFileInput.addEventListener('change', (e) => this.handleFileImport(e));
    this.audioTrackSelect.addEventListener('change', () => this.handleTrackSelect());
    this.deleteTrackBtn.addEventListener('click', () => this.handleDeleteTrack());

    this.localAudio.addEventListener('play', () => {
      if (this.audioMode === 'local') {
        this.isMediaPlaying = true;
        this.updateMediaControlsUI();
      }
    });
    this.localAudio.addEventListener('pause', () => {
      if (this.audioMode === 'local') {
        this.isMediaPlaying = false;
        this.updateMediaControlsUI();
      }
    });

    this.addYtBtn.addEventListener('click', () => this.handleSaveYouTubeStream());
    this.ytUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.handleSaveYouTubeStream().catch((err) => {
          console.error('Failed to save YouTube stream:', err);
        });
      }
    });
    this.ytStreamSelect.addEventListener('change', () => this.handleYouTubeSelect());
    this.deleteYtBtn.addEventListener('click', () => this.handleDeleteYouTubeStream());

    this.mediaPlayPauseBtn.addEventListener('click', () => this.handleMediaPlayPause());
    this.mediaStopBtn.addEventListener('click', () => this.handleMediaStop());
    this.mediaPrevBtn.addEventListener('click', () => this.handleMediaPrev());
    this.mediaNextBtn.addEventListener('click', () => this.handleMediaNext());
  }

  // --- ASYNC STORAGE INITIALIZATION & SKELETON RESOLUTION ---

  private async initStorageAndMedia(): Promise<void> {
    try {
      await this.appStorage.init();
      
      this.tracks = await this.appStorage.getAllTracks();
      this.renderTrackOptions();
      const lastSelectedTrackId = localStorage.getItem('selectedTrackId');
      if (lastSelectedTrackId && this.tracks.some(t => t.id === lastSelectedTrackId)) {
        this.audioTrackSelect.value = lastSelectedTrackId;
      }
      await this.handleTrackSelect();

      this.ytStreams = await this.appStorage.getAllYouTubeStreams();
      this.renderYouTubeOptions();
      const lastSelectedYtId = localStorage.getItem('selectedYtStreamId');
      if (lastSelectedYtId && this.ytStreams.some(s => s.id === lastSelectedYtId)) {
        this.ytStreamSelect.value = lastSelectedYtId;
      }
      this.handleYouTubeSelect();

      this.updateMediaControlsUI();
    } catch (err) {
      console.error('Failed to initialize storage:', err);
      this.mediaPlayingStatus.innerText = 'Storage init error';
    }
  }

  // --- LOCAL TRACKS MANAGEMENT ---

  private renderTrackOptions(): void {
    this.audioTrackSelect.innerHTML = '';

    if (this.tracks.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.innerText = 'No audio files imported';
      option.disabled = true;
      option.selected = true;
      this.audioTrackSelect.appendChild(option);
      this.deleteTrackBtn.disabled = true;
      this.audioFileMeta.innerText = 'Upload audio files (.mp3, .wav, .m4a, etc.). Stored permanently in your browser.';
      return;
    }

    this.deleteTrackBtn.disabled = false;
    this.tracks.forEach((track) => {
      const option = document.createElement('option');
      option.value = track.id;
      option.innerText = track.name;
      this.audioTrackSelect.appendChild(option);
    });
  }

  private async handleFileImport(event: Event): Promise<void> {
    const target = event.target as HTMLInputElement;
    if (!target.files || target.files.length === 0) return;

    const file = target.files[0];
    
    // UI Visual feedback: show spinner and disable interactions
    this.importSpinner.classList.remove('hidden');
    this.importBtnText.innerText = 'Reading audio...';
    this.importBtnLabel.classList.add('opacity-70', 'pointer-events-none');
    this.audioFileMeta.innerText = `Importing ${file.name} to persistent storage...`;

    try {
      const savedTrack = await this.appStorage.saveTrack(file);
      this.tracks.push(savedTrack);
      this.renderTrackOptions();
      this.audioTrackSelect.value = savedTrack.id;
      await this.handleTrackSelect();
    } catch (err) {
      console.error('Failed to save audio file:', err);
      this.audioFileMeta.innerText = 'Failed to import audio file.';
    } finally {
      this.importSpinner.classList.add('hidden');
      this.importBtnText.innerText = '+ Import File';
      this.importBtnLabel.classList.remove('opacity-70', 'pointer-events-none');
      target.value = '';
    }
  }

  private async handleTrackSelect(): Promise<void> {
    const selectedId = this.audioTrackSelect.value;
    const track = this.tracks.find(t => t.id === selectedId);

    if (this.activeTrackUrl) {
      URL.revokeObjectURL(this.activeTrackUrl);
      this.activeTrackUrl = null;
    }

    if (track) {
      localStorage.setItem('selectedTrackId', track.id);

      let blob: Blob | null = null;
      try {
        blob = await this.appStorage.getTrackBlob(track.id);
      } catch (err) {
        console.error('Failed to load track audio:', err);
      }

      // The selection may have changed while the blob was being read.
      if (this.audioTrackSelect.value !== track.id) return;

      if (!blob) {
        this.localAudio.removeAttribute('src');
        this.audioFileMeta.innerText = `Active: ${track.name} • Audio data missing`;
        this.updateMediaControlsUI();
        return;
      }

      // Blob URLs stream straight from the stored Blob; no ArrayBuffer copy.
      this.activeTrackUrl = URL.createObjectURL(blob);
      this.localAudio.src = this.activeTrackUrl;
      this.localAudio.load();

      const sizeMb = ((track.size || blob.size) / (1024 * 1024)).toFixed(2);
      this.audioFileMeta.innerText = `Active: ${track.name} (${sizeMb} MB) • Ready`;

      if (this.isMediaPlaying && this.audioMode === 'local') {
        this.playAudio();
      }
    } else {
      this.localAudio.removeAttribute('src');
    }
    this.updateMediaControlsUI();
  }

  private async handleDeleteTrack(): Promise<void> {
    const selectedId = this.audioTrackSelect.value;
    if (!selectedId) return;

    try {
      await this.appStorage.deleteTrack(selectedId);
      this.tracks = this.tracks.filter(t => t.id !== selectedId);
      this.renderTrackOptions();
      if (this.tracks.length > 0) {
        this.audioTrackSelect.value = this.tracks[0].id;
      }
      await this.handleTrackSelect();
    } catch (err) {
      console.error('Failed to delete track:', err);
    }
  }

  // --- YOUTUBE STREAMS MANAGEMENT ---

  private extractYouTubeID(input: string): string | null {
    try {
      const raw = input.trim();
      const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const isShortHost = host === 'youtu.be';
      const isYouTubeHost =
        host === 'youtube.com' || host.endsWith('.youtube.com') ||
        host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
      if (!isShortHost && !isYouTubeHost) return null;

      let videoId: string | null = null;
      if (isShortHost) {
        videoId = parsed.pathname.split('/').find(Boolean) ?? null;
      } else {
        videoId = parsed.searchParams.get('v');
        if (!videoId) {
          videoId = /^\/(?:embed|v|shorts|live)\/([^/?]+)/.exec(parsed.pathname)?.[1] ?? null;
        }
      }

      return videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null;
    } catch {
      return null;
    }
  }

  private async fetchYouTubeMetadata(videoId: string): Promise<{ title: string; author: string }> {
    try {
      const videoUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`);
      if (response.ok) {
        const data = await response.json();
        return {
          title: data.title || `YouTube Video (${videoId})`,
          author: data.author_name || 'YouTube',
        };
      }
    } catch (e) {
      console.warn('oEmbed request failed, fallback to defaults', e);
    }
    return {
      title: `YouTube Stream (${videoId})`,
      author: 'YouTube',
    };
  }

  private async handleSaveYouTubeStream(): Promise<void> {
    const rawUrl = this.ytUrlInput.value.trim();
    if (!rawUrl) return;

    const videoId = this.extractYouTubeID(rawUrl);
    if (!videoId) {
      alert('Please provide a valid YouTube URL');
      return;
    }

    this.addYtBtn.disabled = true;
    this.ytSaveSpinner.classList.remove('hidden');
    this.addYtBtnText.innerText = 'Fetching info...';

    const metadata = await this.fetchYouTubeMetadata(videoId);
    const newStream: YouTubeStream = {
      id: videoId,
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: metadata.title,
      author: metadata.author,
      thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      createdAt: Date.now(),
    };

    try {
      await this.appStorage.saveYouTubeStream(newStream);
      
      const existingIdx = this.ytStreams.findIndex(s => s.id === newStream.id);
      if (existingIdx !== -1) {
        this.ytStreams[existingIdx] = newStream;
      } else {
        this.ytStreams.push(newStream);
      }

      this.renderYouTubeOptions();
      this.ytStreamSelect.value = newStream.id;
      this.handleYouTubeSelect();
      this.ytUrlInput.value = '';
    } catch (err) {
      console.error('Failed to save YouTube stream:', err);
    } finally {
      this.addYtBtn.disabled = false;
      this.ytSaveSpinner.classList.add('hidden');
      this.addYtBtnText.innerText = '+ Save Stream';
    }
  }

  private renderYouTubeOptions(): void {
    this.ytStreamSelect.innerHTML = '';

    if (this.ytStreams.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.innerText = 'No saved YouTube streams';
      option.disabled = true;
      option.selected = true;
      this.ytStreamSelect.appendChild(option);
      this.deleteYtBtn.disabled = true;
      this.ytInfoCard.classList.add('hidden');
      return;
    }

    this.deleteYtBtn.disabled = false;
    this.ytStreams.forEach((stream) => {
      const option = document.createElement('option');
      option.value = stream.id;
      option.innerText = `${stream.title} (${stream.author})`;
      this.ytStreamSelect.appendChild(option);
    });
  }

  private handleYouTubeSelect(): void {
    const selectedId = this.ytStreamSelect.value;
    const stream = this.ytStreams.find(item => item.id === selectedId);

    if (stream) {
      this.activeYtStream = stream;
      localStorage.setItem('selectedYtStreamId', stream.id);
      this.ytThumb.src = stream.thumbnailUrl;
      this.ytTitle.innerText = stream.title;
      this.ytAuthor.innerText = stream.author;
      this.ytIdTag.innerText = stream.videoId;
      this.ytExternalLink.href = stream.url;
      this.ytInfoCard.classList.remove('hidden');

      if (this.yt.isReady) {
        this.yt.send({
          cmd: 'load',
          videoId: stream.videoId,
          autoplay: this.isMediaPlaying && this.audioMode === 'youtube',
        });
      }
    } else {
      this.activeYtStream = null;
      this.pendingYtPlay = false;
      if (this.yt.isReady) this.yt.send({ cmd: 'stop' });
      this.ytInfoCard.classList.add('hidden');
    }
    this.updateMediaControlsUI();
  }

  private async handleDeleteYouTubeStream(): Promise<void> {
    const selectedId = this.ytStreamSelect.value;
    if (!selectedId) return;

    try {
      await this.appStorage.deleteYouTubeStream(selectedId);
      this.ytStreams = this.ytStreams.filter(s => s.id !== selectedId);
      this.renderYouTubeOptions();
      if (this.ytStreams.length > 0) {
        this.ytStreamSelect.value = this.ytStreams[0].id;
      }
      this.handleYouTubeSelect();
    } catch (err) {
      console.error('Failed to delete YouTube stream:', err);
    }
  }

  // --- MEDIA TOOLBAR CONTROLS ---

  private updateMediaControlsUI(): void {
    if (this.isMediaPlaying) {
      this.mediaPlayIcon.classList.add('hidden');
      this.mediaPauseIcon.classList.remove('hidden');
    } else {
      this.mediaPlayIcon.classList.remove('hidden');
      this.mediaPauseIcon.classList.add('hidden');
    }

    const count = this.audioMode === 'local' ? this.tracks.length : this.ytStreams.length;
    this.mediaPrevBtn.disabled = count <= 1;
    this.mediaNextBtn.disabled = count <= 1;

    if (this.isMediaPlaying) {
      const activeName = this.audioMode === 'local' 
        ? (this.tracks.find(t => t.id === this.audioTrackSelect.value)?.name || 'Local File')
        : (this.activeYtStream?.title || 'YouTube Stream');
      this.mediaPlayingStatus.innerText = `Playing: ${activeName}`;
      this.mediaPlayingStatus.className = 'text-[11px] font-mono text-emerald-500 dark:text-emerald-400 truncate max-w-[160px] sm:max-w-[220px] font-semibold';
    } else {
      this.mediaPlayingStatus.innerText = 'Audio Paused / Idle';
      this.mediaPlayingStatus.className = 'text-[11px] font-mono text-zinc-400 dark:text-zinc-500 truncate max-w-[160px] sm:max-w-[220px]';
    }
  }

  private handleMediaPlayPause(): void {
    if (this.isMediaPlaying) {
      this.pauseAudio();
    } else {
      this.playAudio();
    }
  }

  private handleMediaStop(): void {
    this.pauseAudio();
    if (this.audioMode === 'local') {
      this.localAudio.currentTime = 0;
    } else {
      this.pendingYtPlay = false;
      if (this.yt.isReady) this.yt.send({ cmd: 'stop' });
    }
    this.mediaPlayingStatus.innerText = 'Audio Stopped';
  }

  private handleMediaNext(): void {
    if (this.audioMode === 'local') {
      if (this.tracks.length <= 1) return;
      const currentIndex = this.tracks.findIndex(t => t.id === this.audioTrackSelect.value);
      const nextIndex = (currentIndex + 1) % this.tracks.length;
      this.audioTrackSelect.value = this.tracks[nextIndex].id;
      this.handleTrackSelect().catch((err) => {
        console.error('Failed to select next track:', err);
      });
    } else {
      if (this.ytStreams.length <= 1) return;
      const currentIndex = this.ytStreams.findIndex(s => s.id === this.ytStreamSelect.value);
      const nextIndex = (currentIndex + 1) % this.ytStreams.length;
      this.ytStreamSelect.value = this.ytStreams[nextIndex].id;
      this.handleYouTubeSelect();
    }
  }

  private handleMediaPrev(): void {
    if (this.audioMode === 'local') {
      if (this.tracks.length <= 1) return;
      const currentIndex = this.tracks.findIndex(t => t.id === this.audioTrackSelect.value);
      const prevIndex = (currentIndex - 1 + this.tracks.length) % this.tracks.length;
      this.audioTrackSelect.value = this.tracks[prevIndex].id;
      this.handleTrackSelect().catch((err) => {
        console.error('Failed to select previous track:', err);
      });
    } else {
      if (this.ytStreams.length <= 1) return;
      const currentIndex = this.ytStreams.findIndex(s => s.id === this.ytStreamSelect.value);
      const prevIndex = (currentIndex - 1 + this.ytStreams.length) % this.ytStreams.length;
      this.ytStreamSelect.value = this.ytStreams[prevIndex].id;
      this.handleYouTubeSelect();
    }
  }

  // --- TIMER PROTOCOL ENGINE ---

  private setProtocol(work: number, rest: number, cycles: number): void {
    this.config.workMinutes = work;
    this.config.breakMinutes = rest;
    this.config.totalCycles = cycles;

    this.workInput.value = work.toString();
    this.breakInput.value = rest.toString();
    this.cyclesInput.value = cycles.toString();

    // Presets deliberately begin a fresh session; manual field edits do not.
    this.resetTimer();
  }

  private applyConfig(): void {
    this.totalPhaseSeconds = this.currentPhase === 'work'
      ? this.config.workMinutes * 60
      : this.config.breakMinutes * 60;
    this.secondsRemaining = this.totalPhaseSeconds;
    this.pausedRemainingMs = null;
    this.updateDisplay();
  }

  private readNumberInput(input: HTMLInputElement, fallback: number): number {
    const min = Number.parseInt(input.min, 10);
    const max = Number.parseInt(input.max, 10);
    let value = Number.parseInt(input.value, 10);
    if (!Number.isFinite(value)) value = fallback;
    if (Number.isFinite(min)) value = Math.max(min, value);
    if (Number.isFinite(max)) value = Math.min(max, value);
    input.value = value.toString();
    return value;
  }

  private handleConfigEdit(): void {
    const work = this.readNumberInput(this.workInput, this.config.workMinutes);
    const rest = this.readNumberInput(this.breakInput, this.config.breakMinutes);
    const cycles = this.readNumberInput(this.cyclesInput, this.config.totalCycles);
    const durationsChanged = work !== this.config.workMinutes || rest !== this.config.breakMinutes;
    const cyclesChanged = cycles !== this.config.totalCycles;
    if (!durationsChanged && !cyclesChanged) return;

    this.config.workMinutes = work;
    this.config.breakMinutes = rest;
    this.config.totalCycles = cycles;

    // Before a phase has started, new durations update it immediately. Once
    // running or paused after a start, keep its remaining time and use the new
    // duration at the next phase boundary.
    const phaseUntouched =
      !this.isRunning &&
      this.pausedRemainingMs === null &&
      this.secondsRemaining === this.totalPhaseSeconds;

    if (durationsChanged && phaseUntouched) {
      this.applyConfig();
    } else {
      this.updateDisplay();
    }
  }

  private toggleTimer(): void {
    if (this.isRunning) {
      this.pauseTimer();
    } else {
      this.startTimer();
    }
  }

  // --- REAL-TIME REMAINING-TIME EDITING ---

  private canEditRemainingTime(): boolean {
    return this.isRunning || this.pausedRemainingMs !== null;
  }

  private formatClock(totalSeconds: number): string {
    const total = Math.max(0, Math.floor(totalSeconds));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }

  private parseColonTimerInput(value: string): number | null {
    const parts = value.split(':').map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^\d+$/.test(part))) {
      return null;
    }
    const nums = parts.map((part) => Number.parseInt(part, 10));
    if (parts.length === 2) {
      const [minutes, secs] = nums;
      return secs < 60 ? minutes * 60 + secs : null;
    }
    const [hours, minutes, secs] = nums;
    return minutes < 60 && secs < 60 ? hours * 3600 + minutes * 60 + secs : null;
  }

  /** Accepts "MM:SS", "H:MM:SS", or a bare number of minutes. */
  private parseTimerInput(raw: string): number | null {
    const value = raw.trim();
    if (!value) return null;

    let seconds: number | null;
    if (value.includes(':')) {
      seconds = this.parseColonTimerInput(value);
    } else if (/^\d+$/.test(value)) {
      seconds = Number.parseInt(value, 10) * 60;
    } else {
      return null;
    }

    if (seconds === null || !Number.isFinite(seconds) || seconds <= 0 || seconds > 24 * 3600) {
      return null;
    }
    return seconds;
  }

  private beginTimerEdit(): void {
    if (this.isEditingTimer || !this.canEditRemainingTime()) return;
    this.isEditingTimer = true;
    this.updateTimerEditAffordance();

    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.value = this.formatClock(this.secondsRemaining);
    input.setAttribute('aria-label', 'Remaining time (MM:SS or minutes)');
    input.className = this.timerDisplay.className;
    input.style.width = '6.5ch';
    input.style.background = 'transparent';
    input.style.textAlign = 'center';
    input.style.padding = '0';
    input.style.border = 'none';
    input.style.outline = 'none';
    input.style.color = 'inherit';
    input.style.cursor = 'text';

    this.timerDisplay.replaceChildren(input);
    this.timerEditInput = input;
    input.focus();
    input.select();

    const finish = (commit: boolean) => {
      if (!this.isEditingTimer || this.timerEditInput !== input) return;
      const raw = input.value;
      this.isEditingTimer = false;
      this.timerEditInput = null;
      const seconds = commit ? this.parseTimerInput(raw) : null;
      if (seconds !== null) {
        this.applyRemainingTimeEdit(seconds);
      } else {
        this.updateDisplay();
      }
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  private cancelTimerEdit(): void {
    if (!this.isEditingTimer) return;
    this.isEditingTimer = false;
    this.timerEditInput = null;
  }

  /**
   * Change only the active phase's remaining time. Configured protocol
   * durations stay untouched for future phases.
   */
  private applyRemainingTimeEdit(newRemainingSeconds: number): void {
    const previousRemaining = this.pausedRemainingMs !== null
      ? Math.ceil(this.pausedRemainingMs / 1000)
      : this.secondsRemaining;
    const elapsedSeconds = Math.max(0, this.totalPhaseSeconds - previousRemaining);

    // Keep the progress bar continuous relative to the phase's elapsed time.
    this.totalPhaseSeconds = elapsedSeconds + newRemainingSeconds;
    this.secondsRemaining = newRemainingSeconds;

    if (this.isRunning) {
      this.phaseEndTime = Date.now() + newRemainingSeconds * 1000;
      this.pausedRemainingMs = null;
    } else if (this.pausedRemainingMs !== null) {
      this.pausedRemainingMs = newRemainingSeconds * 1000;
    }

    this.updateDisplay();
  }

  private startTimer(audioDelayMs: number = 0): void {
    this.isRunning = true;
    const remainingMs = this.pausedRemainingMs ?? this.secondsRemaining * 1000;
    this.pausedRemainingMs = null;
    this.phaseEndTime = Date.now() + remainingMs;
    this.updateDisplay();

    // Starting is always a user gesture on the first run, so this is the right
    // moment to unlock the chime's audio context and ask for notification access.
    this.ensureAudioContext();
    void this.requestNotificationPermission();

    this.startPauseBtn.innerText = 'Pause';
    this.startPauseBtn.classList.replace('bg-zinc-900', 'bg-amber-600');
    this.startPauseBtn.classList.replace('dark:bg-zinc-100', 'dark:bg-amber-500');

    if (this.audioDelayTimeout) {
      clearTimeout(this.audioDelayTimeout);
      this.audioDelayTimeout = null;
    }
    if (this.currentPhase === 'work' && this.autoPlayCheck.checked) {
      if (audioDelayMs > 0) {
        // Let the chime finish before the ambient audio comes back in
        this.audioDelayTimeout = window.setTimeout(() => {
          this.audioDelayTimeout = null;
          if (this.isRunning && this.currentPhase === 'work') this.playAudio();
        }, audioDelayMs);
      } else {
        this.playAudio();
      }
    }

    if (this.timerInterval) clearInterval(this.timerInterval);
    this.timerInterval = window.setInterval(() => this.tick(), 250);
  }

  private handleTickTransition(latestTransition: TimerPhase): void {
    this.cancelTimerEdit();
    this.pauseAudio();
    if (this.audioDelayTimeout !== null) {
      window.clearTimeout(this.audioDelayTimeout);
      this.audioDelayTimeout = null;
    }
    if (this.currentPhase === 'work' && this.autoPlayCheck.checked) {
      this.audioDelayTimeout = window.setTimeout(() => {
        this.audioDelayTimeout = null;
        if (this.isRunning && this.currentPhase === 'work') this.playAudio();
      }, 1600);
    }
    this.notifyPhaseChange(latestTransition);
  }

  private tick(): void {
    if (this.phaseEndTime === null) return;

    const now = Date.now();
    let latestTransition: TimerPhase | null = null;
    let completed = false;

    // Advance from scheduled boundaries, not from the time the UI happened to
    // wake up. This also catches up correctly after a long background suspend.
    while (this.phaseEndTime !== null && now >= this.phaseEndTime) {
      const boundary: number = this.phaseEndTime;

      if (this.currentPhase === 'work') {
        this.currentPhase = 'break';
      } else if (this.currentCycle >= this.config.totalCycles) {
        this.phaseEndTime = null;
        completed = true;
        break;
      } else {
        this.currentCycle += 1;
        this.currentPhase = 'work';
      }

      this.totalPhaseSeconds = (this.currentPhase === 'work'
        ? this.config.workMinutes
        : this.config.breakMinutes) * 60;
      this.phaseEndTime = boundary + this.totalPhaseSeconds * 1000;
      latestTransition = this.currentPhase;
    }

    if (completed) {
      this.cancelTimerEdit();
      this.completeSession(false);
      return;
    }

    if (latestTransition !== null) {
      this.handleTickTransition(latestTransition);
    }

    if (this.phaseEndTime !== null) {
      this.secondsRemaining = Math.max(0, Math.ceil((this.phaseEndTime - now) / 1000));
      this.updateDisplay();
    }
  }

  private pauseTimer(): void {
    if (this.phaseEndTime !== null) {
      this.pausedRemainingMs = Math.max(0, this.phaseEndTime - Date.now());
      this.secondsRemaining = Math.ceil(this.pausedRemainingMs / 1000);
      this.phaseEndTime = null;
    }

    this.isRunning = false;
    this.startPauseBtn.innerText = 'Resume';
    this.startPauseBtn.classList.replace('bg-amber-600', 'bg-zinc-900');
    this.startPauseBtn.classList.replace('dark:bg-amber-500', 'dark:bg-zinc-100');

    if (this.timerInterval) clearInterval(this.timerInterval);
    if (this.audioDelayTimeout) {
      clearTimeout(this.audioDelayTimeout);
      this.audioDelayTimeout = null;
    }
    this.pauseAudio();
    this.updateDisplay();
  }

  private resetTimer(): void {
    this.cancelTimerEdit();
    this.hideBanner();
    this.pauseTimer();
    this.phaseEndTime = null;
    this.pausedRemainingMs = null;
    this.currentPhase = 'work';
    this.currentCycle = 1;
    this.startPauseBtn.innerText = 'Start Focus';
    this.applyConfig();
  }

  private skipPhase(): void {
    this.pauseTimer();
    // The user triggered this themselves, so no chime or banner is needed
    this.handlePhaseTransition(true);
  }

  private handlePhaseTransition(silent: boolean = false): void {
    if (this.timerInterval) clearInterval(this.timerInterval);
    this.cancelTimerEdit();
    this.pauseAudio();

    if (this.currentPhase === 'work') {
      this.currentPhase = 'break';
    } else {
      // A cycle is one focus block plus its break. After the last break, stop.
      if (this.currentCycle >= this.config.totalCycles) {
        this.completeSession(silent);
        return;
      }
      this.currentCycle += 1;
      this.currentPhase = 'work';
    }

    this.applyConfig();
    this.startTimer(silent ? 0 : 1600);
    if (!silent) this.notifyPhaseChange(this.currentPhase);
  }

  private completeSession(silent: boolean): void {
    this.resetTimer();
    this.notifyPhaseChange('done', silent);
  }

  // --- PHASE CHANGE ALERTS ---

  private ensureAudioContext(): void {
    try {
      if (!this.audioCtx) {
        const Ctor = window.AudioContext || (window as any).webkitAudioContext;
        if (Ctor) this.audioCtx = new Ctor();
      }
      if (this.audioCtx?.state === 'suspended') {
        void this.audioCtx.resume();
      }
    } catch (err) {
      console.warn('Web Audio unavailable, chime disabled:', err);
    }
  }

  // The webview inside the Tauri desktop app has no web Notification support,
  // so there we go through the native notification plugin instead.
  private isTauri(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  }

  private async requestNotificationPermission(): Promise<void> {
    try {
      if (this.isTauri()) {
        const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
        if (!(await isPermissionGranted())) {
          await requestPermission();
        }
      } else if ('Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
    } catch (err) {
      console.warn('Notification permission unavailable:', err);
    }
  }

  // Three soft notes: rising for "back to focus", falling for "break time"
  private playChime(kind: 'work' | 'break' | 'done'): void {
    const ctx = this.audioCtx;
    if (!ctx) return;

    const notesByKind: Record<'work' | 'break' | 'done', number[]> = {
      work: [523.25, 659.25, 783.99],
      break: [783.99, 659.25, 523.25],
      done: [523.25, 659.25, 783.99, 1046.5],
    };
    const notes = notesByKind[kind];

    const peak = Math.max(0.15, Number.parseFloat(this.volumeSlider.value) || 0.8) * 0.25;
    const start = ctx.currentTime + 0.02;

    notes.forEach((freq, i) => {
      const t = start + i * 0.22;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.95);
    });
  }

  private notifyPhaseChange(kind: 'work' | 'break' | 'done', silent: boolean = false): void {
    const { workMinutes, breakMinutes } = this.config;
    const totalCycles = Math.max(this.currentCycle, this.config.totalCycles);
    let icon: string;
    let title: string;
    let body: string;
    let tone: string;
    let flash: string;

    if (kind === 'break') {
      icon = '☕';
      title = 'Break time';
      body = `Focus block ${this.currentCycle} of ${totalCycles} is done. Step away for ${breakMinutes} min and rest your eyes.`;
      tone = 'bg-blue-50/95 border-blue-300 text-blue-900 dark:bg-blue-950/95 dark:border-blue-800 dark:text-blue-100';
      flash = 'rgba(59, 130, 246, 0.35)';
    } else if (kind === 'work') {
      icon = '🎯';
      title = 'Back to focus';
      body = `Cycle ${this.currentCycle} of ${totalCycles}. ${workMinutes} min of deep work starts now.`;
      tone = 'bg-emerald-50/95 border-emerald-300 text-emerald-900 dark:bg-emerald-950/95 dark:border-emerald-800 dark:text-emerald-100';
      flash = 'rgba(16, 185, 129, 0.35)';
    } else {
      icon = '🎉';
      title = 'Session complete';
      body = `You finished all ${totalCycles} cycles. Nicely done.`;
      tone = 'bg-amber-50/95 border-amber-300 text-amber-900 dark:bg-amber-950/95 dark:border-amber-800 dark:text-amber-100';
      flash = 'rgba(245, 158, 11, 0.35)';
    }

    if (!silent) this.playChime(kind);

    if (silent && kind !== 'done') return;

    this.showBanner(icon, title, body, tone);
    this.timerCard.style.setProperty('--flash-color', flash);
    this.timerCard.classList.remove('phase-flash');
    forceReflow(this.timerCard); // restart the animation
    this.timerCard.classList.add('phase-flash');

    if (!silent) {
      void this.sendSystemNotification(title, body);
      // If it still hasn't been acknowledged, nudge softly a couple of times
      if (kind !== 'done') this.scheduleNudge(kind, 2);
    }
  }

  private showBanner(icon: string, title: string, body: string, toneClasses: string): void {
    this.phaseBannerIcon.innerText = icon;
    this.phaseBannerTitle.innerText = title;
    this.phaseBannerBody.innerText = body;
    this.phaseBanner.className =
      'flex fixed top-4 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-3rem)] max-w-md p-4 rounded-xl border shadow-lg backdrop-blur items-center gap-3 ' +
      toneClasses;
    this.bannerActive = true;
    this.updateDisplay();
  }

  private hideBanner(): void {
    if (this.nudgeTimeout) {
      clearTimeout(this.nudgeTimeout);
      this.nudgeTimeout = null;
    }
    this.phaseBanner.classList.add('hidden');
    this.phaseBanner.classList.remove('flex');
    this.timerCard.classList.remove('phase-flash');
    this.bannerActive = false;
    this.updateDisplay();
  }

  private scheduleNudge(kind: 'work' | 'break', remaining: number): void {
    if (this.nudgeTimeout) clearTimeout(this.nudgeTimeout);
    if (remaining <= 0) return;
    this.nudgeTimeout = window.setTimeout(() => {
      if (!this.bannerActive || !this.isRunning || this.currentPhase !== kind) return;
      this.playChime(kind);
      this.scheduleNudge(kind, remaining - 1);
    }, 45000);
  }

  private async sendSystemNotification(title: string, body: string): Promise<void> {
    try {
      const away = document.hidden || !document.hasFocus();
      if (!away) return;

      if (this.isTauri()) {
        const { isPermissionGranted, sendNotification } = await import('@tauri-apps/plugin-notification');
        if (await isPermissionGranted()) {
          sendNotification({ title: `UberMensch • ${title}`, body });
        }
      } else if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(`UberMensch • ${title}`, { body, silent: true });
      }
    } catch (err) {
      console.warn('System notification failed:', err);
    }
  }

  private updateTimerEditAffordance(): void {
    const editable = this.canEditRemainingTime() && !this.isEditingTimer;
    this.timerDisplay.classList.toggle('cursor-pointer', editable);
    this.timerDisplay.title = editable ? 'Click to edit remaining time (MM:SS or minutes)' : '';
    if (editable) {
      this.timerDisplay.tabIndex = 0;
      this.timerDisplay.setAttribute('role', 'button');
      this.timerDisplay.setAttribute('aria-label', 'Remaining time. Activate to edit.');
    } else {
      this.timerDisplay.removeAttribute('tabindex');
      this.timerDisplay.removeAttribute('role');
      this.timerDisplay.removeAttribute('aria-label');
    }
  }

  private updateDisplay(): void {
    const timeFormatted = this.formatClock(this.secondsRemaining);
    
    if (!this.isEditingTimer) {
      this.timerDisplay.innerText = timeFormatted;
    }
    document.title = `${this.bannerActive ? '🔔 ' : ''}${timeFormatted} • ${this.currentPhase === 'work' ? 'Focus' : 'Break'} | UberMensch`;

    const progress = this.totalPhaseSeconds > 0
      ? Math.min(100, Math.max(0, ((this.totalPhaseSeconds - this.secondsRemaining) / this.totalPhaseSeconds) * 100))
      : 0;
    this.progressBar.style.width = `${progress}%`;
    this.updateTimerEditAffordance();

    this.cycleTracker.innerText = `Cycle ${this.currentCycle} / ${Math.max(this.currentCycle, this.config.totalCycles)}`;
    if (this.currentPhase === 'work') {
      this.phaseBadge.innerText = 'Focus';
      this.phaseBadge.className = 'text-xs font-semibold px-2.5 py-0.5 rounded-full uppercase tracking-wider bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300';
      this.progressBar.className = 'absolute bottom-0 left-0 h-1 bg-emerald-500 transition-all duration-300';
    } else {
      this.phaseBadge.innerText = 'Break';
      this.phaseBadge.className = 'text-xs font-semibold px-2.5 py-0.5 rounded-full uppercase tracking-wider bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300';
      this.progressBar.className = 'absolute bottom-0 left-0 h-1 bg-blue-500 transition-all duration-300';
    }
  }

  // --- AUDIO CONTROLLER ENGINE ---

  private switchAudioSource(mode: 'local' | 'youtube'): void {
    const wasPlaying = this.isMediaPlaying;
    this.pauseAudio();
    this.audioMode = mode;

    if (mode === 'local') {
      this.sourceLocalBtn.className = 'flex-1 py-1.5 px-3 rounded-lg border border-zinc-400 dark:border-zinc-600 bg-zinc-200 dark:bg-zinc-800 font-medium transition-colors';
      this.sourceYtBtn.className = 'flex-1 py-1.5 px-3 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 transition-colors flex items-center justify-center gap-1.5';
      this.localAudioContainer.classList.remove('hidden');
      this.ytInputContainer.classList.add('hidden');
    } else {
      this.sourceYtBtn.className = 'flex-1 py-1.5 px-3 rounded-lg border border-zinc-400 dark:border-zinc-600 bg-zinc-200 dark:bg-zinc-800 font-medium transition-colors flex items-center justify-center gap-1.5';
      this.sourceLocalBtn.className = 'flex-1 py-1.5 px-3 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 transition-colors';
      this.localAudioContainer.classList.add('hidden');
      this.ytInputContainer.classList.remove('hidden');
      this.initYouTube();
    }

    if (wasPlaying || (this.isRunning && this.currentPhase === 'work' && this.autoPlayCheck.checked)) {
      this.playAudio();
    } else {
      this.updateMediaControlsUI();
    }
  }

  private handleVolumeChange(): void {
    const val = Number.parseFloat(this.volumeSlider.value);
    this.localAudio.volume = val;
    if (this.yt.isReady) {
      this.yt.send({ cmd: 'volume', value: val * 100 });
    }
  }

  private playAudio(): void {
    if (this.audioMode === 'local') {
      if (!this.localAudio.src || this.tracks.length === 0) {
        this.mediaPlayingStatus.innerText = 'No file imported';
        return;
      }

      this.localAudio.play()
        .then(() => {
          this.isMediaPlaying = true;
          this.updateMediaControlsUI();
        })
        .catch((err: DOMException) => {
          console.error('Audio play error:', err);
          this.mediaPlayingStatus.innerText = err.name === 'NotAllowedError'
            ? 'WebView blocked autoplay; press Play to retry'
            : 'Audio format unsupported';
          this.isMediaPlaying = false;
          this.updateMediaControlsUI();
        });
    } else if (this.audioMode === 'youtube') {
      if (!this.activeYtStream) {
        this.mediaPlayingStatus.innerText = 'No YouTube stream selected';
        return;
      }
      if (!this.yt.isReady) {
        this.pendingYtPlay = true;
        this.mediaPlayingStatus.innerText = 'Connecting to YouTube...';
        return;
      }
      this.yt.send({ cmd: 'play' });
      this.isMediaPlaying = true;
      this.updateMediaControlsUI();
    }
  }

  private pauseAudio(): void {
    if (this.audioMode === 'local') {
      this.localAudio.pause();
    } else {
      this.pendingYtPlay = false;
      if (this.yt.isReady) this.yt.send({ cmd: 'pause' });
    }
    this.isMediaPlaying = false;
    this.updateMediaControlsUI();
  }

  private initYouTube(): void {
    void this.yt.init(this.ytPlayerContainer);
  }

  private handleYtEvent(event: YtEvent): void {
    switch (event.type) {
      case 'ready': {
        this.ytTabDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-500';
        this.ytTabDot.title = 'YouTube player connected';
        this.ytApiBanner.classList.add('hidden');
        this.handleVolumeChange();
        if (this.activeYtStream) {
          const shouldPlay = this.pendingYtPlay || (this.isMediaPlaying && this.audioMode === 'youtube');
          this.yt.send({ cmd: 'load', videoId: this.activeYtStream.videoId, autoplay: shouldPlay });
          this.pendingYtPlay = false;
        }
        break;
      }
      case 'state':
        if (this.audioMode !== 'youtube') break;
        if (event.state === 1) {
          this.isMediaPlaying = true;
          this.clearYtError();
        } else if (event.state === 2 || event.state === 0) {
          this.isMediaPlaying = false;
        }
        this.updateMediaControlsUI();
        break;
      case 'error':
        this.pendingYtPlay = false;
        this.isMediaPlaying = false;
        this.showYtError(event.code, event.detail);
        this.updateMediaControlsUI();
        break;
    }
  }

  private showYtError(code: number | string, detail?: string): void {
    const messages: Record<string, string> = {
      '2': 'The YouTube URL or video ID is invalid.',
      '5': 'The YouTube player encountered an HTML5 playback error.',
      '100': 'This YouTube video is unavailable, private, or removed.',
      '101': 'The video owner has disabled embedded playback.',
      '150': 'The video owner has disabled embedded playback.',
      '153': 'YouTube did not receive the player client identification (HTTP referrer).',
      endpoint: 'Could not start UberMensch’s local YouTube player endpoint.',
      network: 'Could not load the YouTube IFrame API. Check your connection.',
      timeout: 'The YouTube player did not become ready within 15 seconds. Select YouTube again to retry.',
      autoplay: 'The WebView blocked scripted YouTube playback. Press Play again or check its autoplay settings.',
      player: 'The YouTube player reported an internal error.',
    };
    const message = messages[String(code)] ?? `YouTube player error (${code}).`;
    this.ytApiBannerText.innerText = detail ? `${message} ${detail}` : message;
    this.ytApiBanner.classList.remove('hidden');
    this.ytTabDot.className = 'w-1.5 h-1.5 rounded-full bg-rose-500';
    this.ytTabDot.title = message;
    this.mediaPlayingStatus.innerText = message;
  }

  private clearYtError(): void {
    this.ytApiBanner.classList.add('hidden');
    this.ytTabDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-500';
    this.ytTabDot.title = 'YouTube player connected';
  }

}

window.addEventListener('DOMContentLoaded', () => {
  const app = new FocusApp();
  app.start().catch((err) => {
    console.error('Failed to initialize app:', err);
  });
});