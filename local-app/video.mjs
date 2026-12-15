import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const run = promisify(execFile);

// Only trust the installed encoder path supplied by the host. Never pass a
// user-controlled path, playlist, external stream or filename to the encoder.
export async function encodeShort(file, ffmpeg) {
  if (!(file instanceof File) || !file.size || file.size > 32 * 1024 * 1024) return null;
  const bytes = Buffer.from(await file.arrayBuffer());
  const mp4 = bytes.toString('ascii', 4, 8) === 'ftyp';
  if (!mp4 && bytes.subarray(0, 4).toString('hex') !== '1a45dfa3') return null;
  const cwd = await mkdtemp(join(tmpdir(), 'booksite-short-'));
  let decoding = false;
  try {
    await writeFile(join(cwd, 'input'), bytes, { flag: 'wx', mode: 0o600 });
    const opts = { cwd, windowsHide: true, timeout: 90000, maxBuffer: 131072 };
    const base = ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '2', '-max_pixels', '17000000'];
    decoding = true;
    await run(ffmpeg, [...base, ...(mp4 ? ['-f', 'mov', '-enable_drefs', '0'] : ['-f', 'matroska']),
      '-i', 'input', '-t', '60', '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      // Bound the output without forcing ordinary phone footage to 24 fps.
      // Use display aspect before normalizing non-square source pixels.
      '-vf', "fps='if(gt(source_fps,0),min(60,source_fps),30)'," +
        "scale='max(2,round(360*min(1,dar))*2)':'max(2,round(360*min(1,1/dar))*2)',setsar=1",
      '-pix_fmt', 'yuv420p', '-c:v', 'libvpx-vp9', '-threads', '2', '-deadline', 'realtime', '-cpu-used', '6',
      '-b:v', '900k', '-maxrate', '1300k', '-bufsize', '1800k', '-c:a', 'libopus', '-ac', '2', '-b:a', '80k',
      '-fs', '12000000', 'clip.webm'], opts);
    decoding = false;
    const data = await readFile(join(cwd, 'clip.webm'));
    if (!data.length || data.length >= 12000000) return null;
    const { stdout } = await run(ffmpeg, [...base, '-i', 'clip.webm', '-frames:v', '1', '-vf', 'scale=320:-2',
      '-map_metadata', '-1', '-c:v', 'libwebp', '-f', 'image2pipe', 'pipe:1'], { ...opts, encoding: 'buffer' });
    if (!stdout.length) return null;
    return { bytes: data, poster: stdout.toString('base64') };
  } catch (error) {
    // Only a rejected input is an author validation error. Never send stderr
    // or the command line back to the browser.
    if (decoding && Number.isInteger(error.code) && !error.killed && !error.signal &&
        /Invalid data found when processing input|moov atom not found|EBML header parsing failed|matches no streams/i.test(error.stderr)) return null;
    throw error;
  }
  finally {
    for (const name of ['input', 'clip.webm']) await rm(join(cwd, name), { force: true });
    await rmdir(cwd);
  }
}
