import { createHash } from 'node:crypto';
import { createReadStream, existsSync, openSync, closeSync, readSync, statSync, readdirSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertBusinessId } from './businesses.mjs';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function findVideoFiles(directory) {
  const output = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...findVideoFiles(path));
    else if (entry.isFile() && VIDEO_EXTENSIONS.has(extname(entry.name).toLowerCase())) output.push(path);
  }
  return output.sort();
}

function atomInfo(buffer, offset) {
  if (offset + 8 > buffer.length) return null;
  let size = buffer.readUInt32BE(offset);
  const type = buffer.toString('ascii', offset + 4, offset + 8);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > buffer.length) return null;
    const large = buffer.readBigUInt64BE(offset + 8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(large);
    header = 16;
  } else if (size === 0) {
    size = buffer.length - offset;
  }
  if (size < header) return null;
  return { size, type };
}

export function detectFaststart(path, maxBytes = 32 * 1024 * 1024) {
  const size = statSync(path).size;
  const bytes = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(bytes);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, bytes, 0);
  } finally {
    closeSync(fd);
  }
  let offset = 0;
  let moov = -1;
  let mdat = -1;
  while (offset + 8 <= buffer.length) {
    const atom = atomInfo(buffer, offset);
    if (!atom) break;
    if (atom.type === 'moov' && moov < 0) moov = offset;
    if (atom.type === 'mdat' && mdat < 0) mdat = offset;
    if (moov >= 0 && mdat >= 0) break;
    offset += atom.size;
  }
  if (moov < 0) return false;
  return mdat < 0 || moov < mdat;
}

function ratio(value) {
  if (!value || typeof value !== 'string') return null;
  const [left, right] = value.split('/').map(Number);
  return right ? left / right : left || null;
}

export function probeVideo(path) {
  const result = spawnSync('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path,
  ], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') throw new Error('未找到 ffprobe');
  if (result.status !== 0) throw new Error(`ffprobe 失败：${result.stderr.trim()}`);
  const parsed = JSON.parse(result.stdout);
  const video = parsed.streams?.find((stream) => stream.codec_type === 'video') || {};
  const audio = parsed.streams?.find((stream) => stream.codec_type === 'audio') || {};
  const rotation = Number(video.tags?.rotate ?? video.side_data_list?.find((item) => item.rotation != null)?.rotation ?? 0);
  const swap = Math.abs(rotation) % 180 === 90;
  return {
    duration: Number(parsed.format?.duration) || null,
    width: swap ? video.height ?? null : video.width ?? null,
    height: swap ? video.width ?? null : video.height ?? null,
    rotation,
    fps: ratio(video.avg_frame_rate || video.r_frame_rate),
    vcodec: video.codec_name ?? null,
    acodec: audio.codec_name ?? null,
    size: Number(parsed.format?.size) || statSync(path).size,
    faststart: detectFaststart(path),
  };
}

export async function inspectVideo(path, businessId) {
  assertBusinessId(businessId);
  if (!existsSync(path)) throw new Error(`文件不存在：${path}`);
  const sha256 = await sha256File(path);
  const probe = probeVideo(path);
  return { businessId, path: resolve(path), sha256, title: basename(path), ...probe };
}

export async function scanDirectory(db, directory, businessId, { apply = false, probe = inspectVideo } = {}) {
  assertBusinessId(businessId);
  if (!existsSync(directory)) throw new Error(`扫描目录不存在：${directory}`);
  const results = [];
  const insert = db.prepare(`
    INSERT INTO assets (
      business_id, sha256, path, title, duration, width, height, rotation, fps,
      vcodec, acodec, size, faststart, tags, demo
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  for (const path of findVideoFiles(directory)) {
    const item = await probe(path, businessId);
    const existing = db.prepare('SELECT id, business_id, path FROM assets WHERE sha256 = ?').get(item.sha256);
    if (existing && existing.business_id !== businessId) {
      results.push({ status: 'conflict', path, sha256: item.sha256, existingBusiness: existing.business_id });
      continue;
    }
    if (existing) {
      results.push({ status: 'existing', path, sha256: item.sha256, id: existing.id });
      continue;
    }
    let id = null;
    if (apply) {
      const result = insert.run(
        businessId, item.sha256, item.path, item.title, item.duration, item.width, item.height,
        item.rotation, item.fps, item.vcodec, item.acodec, item.size, item.faststart ? 1 : 0, '',
      );
      id = Number(result.lastInsertRowid);
      db.prepare('INSERT INTO logs (business_id, asset_id, action, detail) VALUES (?, ?, ?, ?)')
        .run(businessId, id, 'asset.scan', JSON.stringify({ path: item.path, sha256: item.sha256 }));
    }
    results.push({ status: 'new', path, sha256: item.sha256, id, metadata: item });
  }
  return results;
}
