
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const levels = [
  { name: '360p', width: 640, height: 360, bitrate: '750k', audio: '96k', bandwidth: 1_050_000 },
  { name: '720p', width: 1280, height: 720, bitrate: '1900k', audio: '128k', bandwidth: 2_550_000 },
];

export async function ffmpeg(args) {
  await execute(process.env.FFMPEG ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args]);
}

async function probe(input) {
  const { stdout } = await execute(process.env.FFPROBE ?? 'ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', input,
  ]);
  return JSON.parse(stdout);
}

async function packVersion({ input, output, staging, version, duration, hasAudio }) {
  const key = randomBytes(16);
  const keyId = randomUUID();
  const outputDir = join(output, 'media', version);
  await mkdir(outputDir, { recursive: true });
  const master = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const level of levels) {
    const pattern = level.name + '-%05d.ts';
    const playlist = level.name + '.m3u8';
    await ffmpeg([
      '-y', '-i', input, '-t', String(duration), '-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0'] : []),
      '-vf', 'scale=' + level.width + ':' + level.height +
        ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' +
        level.width + ':' + level.height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-b:v', level.bitrate,
      '-maxrate', level.bitrate, '-bufsize', level.bitrate, '-g', '120', '-sc_threshold', '0',
      '-force_key_frames', 'expr:gte(t,n_forced*4)', '-c:a', 'aac', '-b:a', level.audio, '-ar', '48000',
      '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
      '-hls_segment_filename', join(staging, pattern), join(staging, playlist),
    ]);
    const clear = (await readFile(join(staging, playlist), 'utf8')).trimEnd().split(/\r?\n/);
    const encrypted = [];
    for (let i = 0; i < clear.length; i++) {
      if (!clear[i].startsWith('#EXTINF:')) {
        encrypted.push(clear[i]);
        continue;
      }
      const segment = clear[i + 1];
      if (!/^[a-zA-Z0-9_-]+\.ts$/.test(segment ?? '')) throw new Error('Unexpected segment path');
      const iv = randomBytes(16);
      const cipher = createCipheriv('aes-128-cbc', key, iv);
      const contents = await readFile(join(staging, segment));
      await writeFile(join(outputDir, segment), Buffer.concat([cipher.update(contents), cipher.final()]));
      await rm(join(staging, segment));
      encrypted.push('#EXT-X-KEY:METHOD=AES-128,URI="keys/' + keyId + '",IV=0x' + iv.toString('hex'));
      encrypted.push(clear[i], segment);
      i++;
    }
    await writeFile(join(outputDir, playlist), encrypted.join('\n') + '\n');
    master.push('#EXT-X-STREAM-INF:BANDWIDTH=' + level.bandwidth +
      ',RESOLUTION=' + level.width + 'x' + level.height, playlist);
  }
  await writeFile(join(outputDir, 'master.m3u8'), master.join('\n') + '\n');
  await writeFile(join(output, 'keys', version + '.key'), key, { mode: 0o600, flag: 'wx' });
  return { version, keyId, duration };
}

export async function packageVod({ input, output = '.media', assetId = 'demo', previewSeconds = 10 }) {
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(assetId)) throw new Error('Invalid asset ID');
  const staging = await mkdtemp(join(tmpdir(), 'tarsier-vod-'));
  const generation = randomBytes(8).toString('hex');
  const version = assetId + '-' + generation;
  const fullVersion = version + '-full';
  const previewVersion = version + '-preview';
  const catalogPath = join(output, 'catalog.json');
  const catalogTemp = join(output, 'catalog-' + generation + '.json');
  try {
    const metadata = await probe(input);
    const duration = Number(metadata.format?.duration);
    if (!Number.isFinite(duration) || !Number.isFinite(previewSeconds) ||
        previewSeconds < 1 || previewSeconds >= duration ||
        !metadata.streams?.some(stream => stream.codec_type === 'video')) {
      throw new Error('Input needs a video stream and a preview length shorter than the video');
    }
    const hasAudio = metadata.streams?.some(stream => stream.codec_type === 'audio') ?? false;
    await mkdir(join(output, 'keys'), { recursive: true, mode: 0o700 });
    let catalog;
    try {
      catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      catalog = {};
    }
    const full = await packVersion({ input, output, staging, version: fullVersion, duration, hasAudio });
    const preview = await packVersion({
      input, output, staging, version: previewVersion, duration: previewSeconds, hasAudio,
    });
    const entry = { full, preview };
    await writeFile(catalogTemp, JSON.stringify({ ...catalog, [assetId]: entry }, null, 2) + '\n');
    await rename(catalogTemp, catalogPath);
    return entry;
  } catch (error) {
    await Promise.all([
      rm(catalogTemp, { force: true }),
      ...[fullVersion, previewVersion].flatMap(name => [
        rm(join(output, 'media', name), { recursive: true, force: true }),
        rm(join(output, 'keys', name + '.key'), { force: true }),
      ]),
    ]);
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , input, output, assetId, preview] = process.argv;
  if (!input) throw new Error('Usage: npm run package:vod -- <input> [output] [assetId] [previewSeconds]');
  const result = await packageVod({ input, output, assetId, previewSeconds: preview === undefined ? 10 : Number(preview) });
  console.log('Published', result.full.version, 'and', result.preview.version);
}
