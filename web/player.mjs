
const activeContent = new Set(['preview', 'full']);
const doubleTapMs = 260;

export class TarsierPlayer extends EventTarget {
  constructor({ root, video, Plyr, Hls, host, iconUrl = '/vendor/plyr.svg', blankVideo = '/blank.mp4' }) {
    super();
    Object.assign(this, { root, video, Hls, host });
    this.phase = 'idle';
    this.lifetime = new AbortController();
    const signal = this.lifetime.signal;
    this.plyr = new Plyr(video, {
      controls: ['play-large', 'play', 'progress', 'current-time', 'duration', 'mute', 'volume', 'fullscreen'],
      clickToPlay: false, hideControls: !window.matchMedia('(any-pointer: coarse)').matches, keyboard: { focused: false, global: false },
      fullscreen: { enabled: true, fallback: true, iosNative: true },
      iconUrl, blankVideo,
    });
    video.addEventListener('ended', () => this.onEnded(), { signal });
    video.addEventListener('timeupdate', () => {
      if (this.phase === 'ad' && !video.seeking) this.adPosition = video.currentTime;
      this.checkPreviewLimit();
    }, { signal });
    video.addEventListener('seeking', () => this.enforceSeekBounds(), { signal });
    video.addEventListener('playing', () => this.onPlaying(), { signal });
    video.addEventListener('waiting', () => this.armAdTimeout('ad_stalled'), { signal });
    video.addEventListener('pause', () => {
      if (this.phase === 'ad') clearTimeout(this.adTimer);
    }, { signal });
    video.addEventListener('error', () => this.onMediaError(), { signal });
    this.bindGestures(signal);
  }

  setPhase(phase, issue = null) {
    this.phase = phase;
    this.root.dataset.phase = phase;
    this.dispatchEvent(new CustomEvent('statechange', { detail: { phase, issue } }));
  }

  report(name, details = {}) {
    const event = {
      name, playbackId: this.playbackId, sessionId: this.session?.sessionId ?? null,
      position: Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0,
      ...details,
    };
    this.dispatchEvent(new CustomEvent('playbackevent', { detail: event }));
    if (this.host.report) Promise.resolve().then(() => this.host.report(event)).catch(() => {});
  }

  async start(assetId, ad = null) {
    if (!['idle', 'ended', 'error'].includes(this.phase)) return;
    const previous = this.session;
    this.session = null;
    if (previous) Promise.resolve().then(() => this.host.endSession?.(previous.sessionId)).catch(() => {});
    this.assetId = assetId;
    this.playbackId = crypto.randomUUID();
    this.ad = ad;
    this.adStarted = false;
    this.adFinished = false;
    this.adPosition = 0;
    this.contentFirstFrame = false;
    this.previewStarted = false;
    this.recoveringMedia = false;
    this.resumeAt = 0;
    this.mediaRecovered = false;
    if (!ad) return this.openContent();
    this.setPhase('ad');
    this.adStartAt = performance.now();
    this.replaceSource(ad.url, false);
    this.armAdTimeout('ad_load_timeout');
    return this.requestPlay();
  }

  clearSource() {
    clearTimeout(this.adTimer);
    this.sourceLifetime?.abort();
    this.hls?.destroy();
    this.hls = null;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }

  replaceSource(url, isHls, position = null) {
    this.clearSource();
    this.sourceLifetime = new AbortController();
    const signal = this.sourceLifetime.signal;
    if (position !== null && position > 0) {
      this.video.addEventListener('loadedmetadata', () => this.seekTo(position), { once: true, signal });
    }
    if (!isHls || (this.video.canPlayType('application/vnd.apple.mpegurl') && !this.host.preferHlsJs)) {
      this.video.src = url;
      return;
    }
    if (!this.Hls.isSupported()) throw new Error('unsupported_hls');
    this.hls = new this.Hls({
      xhrSetup(xhr) { xhr.withCredentials = true; },
    });
    const hls = this.hls;
    hls.on(this.Hls.Events.ERROR, (_, data) => {
      if (signal.aborted || !data.fatal) return;
      const status = data.response?.code ?? data.networkDetails?.status;
      this.onMediaError(status);
    });
    hls.loadSource(url);
    hls.attachMedia(this.video);
  }

  async openContent({ unlocked = false, resumeAt = 0, autoplay = true } = {}) {
    if (this.lifetime.signal.aborted) return;
    const playbackId = this.playbackId;
    this.setPhase('loading');
    this.contentStartAt = performance.now();
    try {
      const session = await this.host.createSession(this.assetId);
      if (this.lifetime.signal.aborted || playbackId !== this.playbackId) return;
      if (unlocked && session.mode !== 'full') {
        // A newly issued preview may replace the same path's playback cookie.
        // Keep it until the next successful unlock or until the player closes.
        this.session = session;
        this.setPhase('locked', 'entitlement_pending');
        return;
      }
      const prior = this.session;
      this.session = session;
      if (prior && prior.manifestUrl !== session.manifestUrl) {
        Promise.resolve().then(() => this.host.endSession?.(prior.sessionId)).catch(() => {});
      }
      this.contentFirstFrame = false;
      this.resumeStartedAt = unlocked ? this.contentStartAt : null;
      this.setPhase(session.mode);
      this.replaceSource(session.manifestUrl, true, resumeAt);
      this.scheduleRefresh();
      if (autoplay) await this.requestPlay();
    } catch (error) {
      if (!this.lifetime.signal.aborted && playbackId === this.playbackId) {
        if (unlocked) this.setPhase('locked', error.code ?? error.message);
        else this.fail(error.code ?? error.message);
      }
    }
  }

  async requestPlay() {
    const source = this.sourceLifetime;
    this.armAdTimeout('ad_load_timeout');
    try {
      await this.video.play();
      if (source === this.sourceLifetime && this.phase === 'ad' && this.video.paused) {
        clearTimeout(this.adTimer);
      }
    } catch (error) {
      if (!source || source.signal.aborted || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') {
        clearTimeout(this.adTimer);
        this.setPhase(this.phase, 'play_gesture_required');
      } else {
        this.onMediaError();
      }
    }
  }

  togglePlayback() {
    if (this.phase !== 'ad' && !activeContent.has(this.phase)) return;
    if (this.video.paused) {
      this.armAdTimeout('ad_load_timeout');
      void this.requestPlay();
    } else {
      this.video.pause();
      clearTimeout(this.adTimer);
    }
  }

  armAdTimeout(reason) {
    if (this.phase !== 'ad') return;
    clearTimeout(this.adTimer);
    this.adTimer = setTimeout(() => this.finishAd(reason), this.ad.timeoutMs ?? 12_000);
  }

  finishAd(reason = null) {
    if (this.phase !== 'ad' || this.adFinished) return;
    this.adFinished = true;
    this.report(reason ? 'ad_error' : 'ad_complete', {
      adId: this.ad.id, reason, elapsedMs: performance.now() - this.adStartAt,
    });
    this.clearSource();
    if (reason && this.ad.failurePolicy !== 'continue') this.setPhase('error', 'ad_failed');
    else void this.openContent();
  }

  onPlaying() {
    const phase = this.phase;
    if (phase === 'ad') {
      clearTimeout(this.adTimer);
      if (this.adStarted) return;
      this.adStarted = true;
      this.report('ad_start', { adId: this.ad.id });
    } else if (activeContent.has(phase)) {
      if (phase === 'preview' && !this.previewStarted) {
        this.previewStarted = true;
        this.report('preview_start');
      }
      if (this.contentFirstFrame) return;
      this.contentFirstFrame = true;
    } else return;

    const signal = this.sourceLifetime.signal;
    const firstFrame = () => {
      if (signal.aborted || this.phase !== phase) return;
      if (phase === 'ad') {
        this.report('ad_first_frame', { adId: this.ad.id, elapsedMs: performance.now() - this.adStartAt });
      } else {
        this.report('content_first_frame', { elapsedMs: performance.now() - this.contentStartAt });
        if (this.resumeStartedAt !== null) {
          this.report('content_resume', { elapsedMs: performance.now() - this.resumeStartedAt });
          this.resumeStartedAt = null;
        }
      }
    };
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      const frame = this.video.requestVideoFrameCallback(firstFrame);
      signal.addEventListener('abort', () => this.video.cancelVideoFrameCallback(frame), { once: true });
    } else {
      firstFrame();
    }
  }

  onEnded() {
    if (!this.video.ended) return;
    if (this.phase === 'ad') this.finishAd();
    else if (this.phase === 'preview') this.lockPreview();
    else if (this.phase === 'full') {
      clearTimeout(this.refreshTimer);
      this.setPhase('ended');
    }
  }

  checkPreviewLimit() {
    if (this.phase === 'preview' && this.video.currentTime >= this.session.allowedRange.end) {
      this.lockPreview();
    }
  }

  lockPreview() {
    if (this.phase !== 'preview') return;
    this.resumeAt = Math.min(this.session.allowedRange.end, this.video.currentTime);
    this.resumePlaying = !this.video.paused || this.video.ended;
    this.video.pause();
    clearTimeout(this.refreshTimer);
    this.setPhase('locked');
    this.report('preview_limit_reached', { position: this.resumeAt });
  }

  async unlock() {
    if (this.phase !== 'locked' || this.unlockPending) return;
    this.unlockPending = true;
    const playbackId = this.playbackId;
    this.report('unlock_clicked', { position: this.resumeAt });
    try {
      await this.host.requestUnlock(this.assetId);
      if (this.phase === 'locked' && playbackId === this.playbackId && !this.lifetime.signal.aborted) {
        await this.openContent({ unlocked: true, resumeAt: this.resumeAt, autoplay: this.resumePlaying });
      }
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.setPhase('locked', error.code ?? error.message);
    } finally {
      this.unlockPending = false;
    }
  }

  seekBounds() {
    if (!activeContent.has(this.phase) || !this.session || !this.video.seekable.length) return [];
    const { start, end } = this.session.allowedRange;
    const ranges = [];
    for (let i = 0; i < this.video.seekable.length; i++) {
      const left = Math.max(start, this.video.seekable.start(i));
      const right = Math.min(end, this.video.seekable.end(i));
      if (right >= left) ranges.push([left, right]);
    }
    return ranges;
  }

  seekTo(time) {
    const candidates = this.seekBounds().map(([start, end]) => Math.min(end, Math.max(start, time)));
    if (!candidates.length || !Number.isFinite(time)) return;
    const target = candidates.reduce((closest, value) =>
      Math.abs(value - time) < Math.abs(closest - time) ? value : closest);
    if (Math.abs(target - this.video.currentTime) > 0.025) this.video.currentTime = target;
  }

  enforceSeekBounds() {
    if (this.phase === 'ad' && Math.abs(this.video.currentTime - this.adPosition) > 0.025) {
      this.video.currentTime = this.adPosition;
    } else if (this.phase === 'locked' && Math.abs(this.video.currentTime - this.resumeAt) > 0.025) {
      this.video.currentTime = this.resumeAt;
    } else if (activeContent.has(this.phase)) {
      this.seekTo(this.video.currentTime);
      this.checkPreviewLimit();
    }
  }

  scheduleRefresh(delay = this.session.refreshAt - Date.now()) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      void this.refresh().catch(error => {
        if (!activeContent.has(this.phase)) return;
        if (error.status === 401 || error.status === 403 || Date.now() >= this.session.expiresAt) {
          this.fail(error.code ?? 'playback_expired');
        } else {
          this.scheduleRefresh(5000);
        }
      });
    }, Math.max(1000, delay));
  }

  refresh() {
    if (this.refreshPending?.sessionId === this.session.sessionId) return this.refreshPending.promise;
    const current = this.session;
    const promise = this.host.refreshSession(current.sessionId).then(session => {
      if (this.session?.sessionId !== current.sessionId || !activeContent.has(this.phase)) return false;
      this.session = session;
      this.scheduleRefresh();
      this.report('playback_refresh');
      return true;
    }).finally(() => {
      if (this.refreshPending?.promise === promise) this.refreshPending = null;
    });
    this.refreshPending = { sessionId: current.sessionId, promise };
    return promise;
  }

  async onMediaError(status = null) {
    if (this.phase === 'ad') return this.finishAd('ad_media_error');
    if (!activeContent.has(this.phase) || this.recoveringMedia) return;
    const current = this.session;
    const source = this.sourceLifetime;
    const nearExpiry = Date.now() >= current.expiresAt - 1000;
    if (!this.mediaRecovered && (status === 401 || status === 403 || nearExpiry)) {
      this.recoveringMedia = true;
      const position = this.video.currentTime;
      const wasPaused = this.video.paused;
      try {
        if (!await this.refresh() || source.signal.aborted) return;
        this.mediaRecovered = true;
        this.replaceSource(this.session.manifestUrl, true, position);
        if (!wasPaused) await this.requestPlay();
        return;
      } catch {
        if (source.signal.aborted) return;
      } finally {
        this.recoveringMedia = false;
      }
    }
    this.fail('content_media_error');
  }

  fail(reason) {
    clearTimeout(this.refreshTimer);
    this.clearSource();
    this.report('playback_error', { reason });
    this.setPhase('error', reason);
  }

  bindGestures(signal) {
    let pointer;
    let tapTimer;
    let previousTap = null;
    this.root.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'touch' || !event.isPrimary || event.target !== this.video) return;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }, { signal });
    this.root.addEventListener('pointercancel', () => { pointer = null; }, { signal });
    this.root.addEventListener('pointerup', event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      const x = event.clientX - pointer.x;
      const y = event.clientY - pointer.y;
      pointer = null;
      if (x >= 55 && Math.abs(y) < x / 2) {
        clearTimeout(tapTimer);
        previousTap = null;
        this.seekTo(this.video.currentTime + 10);
        return;
      }
      if (Math.hypot(x, y) > 12) return;
      if (previousTap && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) <= 32) {
        clearTimeout(tapTimer);
        previousTap = null;
        this.togglePlayback();
        return;
      }
      clearTimeout(tapTimer);
      previousTap = { x: event.clientX, y: event.clientY };
      tapTimer = setTimeout(() => {
        previousTap = null;
        this.plyr.toggleControls();
      }, doubleTapMs);
    }, { signal });
    signal.addEventListener('abort', () => clearTimeout(tapTimer), { once: true });
  }

  destroy() {
    this.lifetime.abort();
    clearTimeout(this.refreshTimer);
    this.clearSource();
    this.plyr.destroy();
    if (this.session) Promise.resolve().then(() => this.host.endSession?.(this.session.sessionId)).catch(() => {});
  }
}
