
import { TarsierPlayer } from './player.mjs';

async function post(path, payload) {
  const result = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: payload ? { 'Content-Type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (result.status === 204) return;
  const json = await result.json().catch(() => ({}));
  if (!result.ok) throw Object.assign(new Error(json.code ?? 'request_failed'), { status: result.status, code: json.code });
  return json;
}

function initialize() {
  const root = document.querySelector('#player');
  const action = document.querySelector('#action');
  const reset = document.querySelector('#reset');
  const overlay = document.querySelector('#overlay');
  const prompt = document.querySelector('#prompt');
  const description = document.querySelector('#description');
  const status = document.querySelector('#status');
  const adLabel = document.querySelector('#ad');
  const preroll = { id: 'demo-preroll', url: '/demo/preroll.mp4', failurePolicy: 'continue' };
  const player = new TarsierPlayer({
    root, video: root.querySelector('video'), Plyr: window.Plyr, Hls: window.Hls,
    host: {
      createSession: assetId => post('/api/playback/sessions', { assetId }),
      refreshSession: id => post('/api/playback/sessions/' + id + '/refresh'),
      endSession: id => post('/api/playback/sessions/' + id + '/end'),
      report: event => post('/api/playback/events', event),
      requestUnlock: () => post('/demo/unlock'),
    },
  });
  let nextAction = () => player.start('demo', preroll);
  const labels = {
    ad: '前贴片', loading: '正在获取播放授权…', preview: '正在播放试看', full: '正在播放完整版',
    locked: '试看结束', ended: '播放结束', error: '播放失败',
  };

  function show(title, text, button, callback) {
    overlay.hidden = false;
    prompt.textContent = title;
    description.textContent = text;
    action.hidden = !button;
    if (button) action.textContent = button;
    nextAction = callback;
  }

  player.addEventListener('statechange', ({ detail: { phase, issue } }) => {
    overlay.hidden = true;
    adLabel.hidden = phase !== 'ad';
    status.textContent = labels[phase] ?? '';
    const videoControls = root.querySelector('.plyr');
    if (videoControls) videoControls.inert = ['idle', 'locked', 'loading', 'ended', 'error'].includes(phase);
    if (phase === 'loading') show('正在准备回放', '正在获取媒体访问权限。');
    else if (phase === 'locked') {
      reset.hidden = false;
      show('试看结束', issue ? '授权尚未生效，可以再次确认。' : '解锁完整版后继续当前进度。',
        '模拟解锁并续播', () => player.unlock());
    } else if (phase === 'error') {
      show('回放暂时不可用', '请重试。', '重新播放', () => player.start('demo', preroll));
    } else if (phase === 'ended') {
      show('播放结束', '可以再次观看回放。', '重新播放', () => player.start('demo', preroll));
    } else if (issue === 'play_gesture_required') {
      show('点击继续播放', '浏览器需要一次手动操作。', '继续播放', async () => {
        overlay.hidden = true;
        await player.requestPlay();
      });
    } else if (phase === 'full') reset.hidden = false;
  });
  action.addEventListener('click', async () => {
    action.disabled = true;
    try {
      await nextAction?.();
    } finally {
      action.disabled = false;
    }
  });
  reset.addEventListener('click', async () => {
    await post('/demo/reset');
    player.destroy();
    location.reload();
  });
  window.addEventListener('pagehide', event => {
    if (!event.persisted) player.destroy();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else initialize();
