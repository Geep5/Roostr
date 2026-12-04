/**
 * Poster Studio's own renderer, run by `roostr-poster` (poster.ts) under
 * Node inside a Poster Studio checkout - nothing here is Roostr's design:
 * the poster is the studio's `createPosterScene` and `posterSVG`, with the
 * project normalized the way the studio's editor saves and exports it.
 *
 *   node poster-render.mjs <job.json>
 *
 * The job names the studio folder, the poster's content and options, the
 * work folder, and how many video frames to draw (0 = one still). Writes
 * `poster.svg` (self-contained: the photo is a data URI) and, for a video,
 * `f00000.svg`... referring to the photo by file name so every frame stays
 * small. Prints one JSON line: {"width","height","seconds","frames"} or
 * {"error"} with exit 1.
 */
import {spawnSync} from 'node:child_process';
import {readFileSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const fail = message => {
  console.log(JSON.stringify({error: message}));
  process.exit(1);
};

const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = file => import(pathToFileURL(join(job.studio, 'src', file)).href);
const [{STUDIO_DEFAULTS, defaultStudioDrafts, studioProject}, {createPosterScene, posterSVG, cleanHeadline, cleanDetail}, {posterLoopSeconds}, {silhouetteFromPixels}, {MAX_IMAGE_DATA_LENGTH}, {COPY_FONT}] = await Promise.all(
  ['project-state.js', 'scene.js', 'loop-motion.js', 'cutout-response.js', 'poster-image.js', 'data/copy-outlines.js'].map(load),
);

if (cleanHeadline(job.headline) !== job.headline) fail('The headline uses characters Poster Studio cannot draw: only A-Z, 0-9, spaces, new lines and & ! ? . - (at most 120 characters).');
if (cleanDetail(job.text) !== job.text) {
  const missing = [...new Set([...job.text].filter(ch => ch !== '\n' && !COPY_FONT.glyphs[ch]))];
  const lines = job.text.split('\n');
  fail(missing.length ? `The supporting text uses characters the studio's font lacks: ${missing.join(' ')}`
    : lines.length > 2 ? 'The supporting text has more than 2 lines.'
    : 'The supporting text is too long: at most 80 characters a line and 160 in all.');
}

function ffmpeg(args, input) {
  const res = spawnSync('ffmpeg', ['-v', 'error', ...args], {input, maxBuffer: 64 * 1024 * 1024});
  if (res.error) fail('ffmpeg is not installed: run `brew install ffmpeg` (images are read with it).');
  if (res.status !== 0) fail(`ffmpeg could not read the image: ${String(res.stderr).trim().slice(-300)}`);
  return res.stdout;
}

/**
 * The photo as the studio's image import makes it (src/image-import.js),
 * with ffmpeg for the canvas: at most 1600 px, transparent edges trimmed,
 * a data URI under the project limit, and the cut-out's silhouette.
 */
function prepareImage(path) {
  if (!/\.(png|jpe?g|webp)$/i.test(path)) fail('--image must be a PNG, JPG or WebP.');
  let bytes;
  try { bytes = statSync(path).size; } catch { fail(`--image ${path} does not exist.`); }
  if (bytes > 20 * 1024 * 1024) fail('--image must be smaller than 20 MB.');
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path], {encoding: 'utf8'});
  if (probe.error) fail('ffprobe is not installed: run `brew install ffmpeg`.');
  const [w0, h0] = probe.stdout.trim().split(',').map(Number);
  if (!w0 || !h0) fail(`${path} could not be opened as an image.`);
  if (w0 * h0 > 40_000_000) fail('--image must have fewer than 40 million pixels.');
  const scale = Math.min(1, 1600 / Math.max(w0, h0));
  let w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
  let pixels = ffmpeg(['-i', path, '-vf', `scale=${w}:${h}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  let hasAlpha = false, left = w, top = h, right = -1, bottom = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = pixels[(y * w + x) * 4 + 3];
    if (a < 250) hasAlpha = true;
    if (a > 8) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  }
  if (right < left) fail('--image is completely transparent.');
  if (hasAlpha && (left > 0 || top > 0 || right < w - 1 || bottom < h - 1)) {
    const cw = right - left + 1, ch = bottom - top + 1;
    pixels = ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', '-', '-vf', `crop=${cw}:${ch}:${left}:${top}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], pixels);
    w = cw; h = ch;
  }
  const raw = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', '-'];
  const mime = hasAlpha ? 'image/png' : 'image/jpeg';
  let ow = w, oh = h, src = '', encoded;
  for (;;) {
    const size = ['-vf', `scale=${ow}:${oh}`, '-frames:v', '1', '-f', 'image2pipe'];
    encoded = ffmpeg([...raw, ...size, ...(hasAlpha ? ['-c:v', 'png'] : ['-c:v', 'mjpeg', '-q:v', '3', '-pix_fmt', 'yuvj444p']), '-'], pixels);
    src = `data:${mime};base64,${encoded.toString('base64')}`;
    if (src.length <= MAX_IMAGE_DATA_LENGTH) break;
    if (Math.max(ow, oh) <= 600) fail('--image is too detailed for a poster project: try a smaller image.');
    ow = Math.max(1, Math.round(ow * .8)); oh = Math.max(1, Math.round(oh * .8));
  }
  const mask = ffmpeg([...raw, '-vf', 'scale=64:64', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], pixels);
  return {
    asset: {src, width: ow, height: oh, name: 'Poster image', hasAlpha, silhouette: silhouetteFromPixels(mask, 64, 64)},
    bytes: encoded, file: hasAlpha ? 'photo.png' : 'photo.jpg',
  };
}

const image = job.image ? prepareImage(job.image) : null;
const state = {...STUDIO_DEFAULTS, direction: job.treatment, palette: job.palette, format: job.format, motionCurve: job.curve, phase: 0,
  media: image ? {asset: image.asset, layout: job.layout} : null};
const drafts = defaultStudioDrafts();
drafts[job.treatment] = {...drafts[job.treatment], headline: job.headline, detail: job.text};
let project;
try { project = studioProject(state, drafts); } catch (error) { fail(`Poster Studio refused the poster: ${error.message}`); }
// The studio always draws its Maker Faire Kochi logo in the footer. `--logo` puts another
// image in its place (SVG <image> keeps that image's own proportions inside the logo's box);
// `--no-logo` drops it and centres the supporting text in the row the two shared.
const logoHref = job.logo ? logoDataUri(job.logo) : '';
function brand(scene) {
  if (!job.logo && job.showLogo !== false) return scene;
  const box = scene.regions.logo;
  const at = scene.ops.findIndex(op => op.kind === 'image' && !op.source && op.x === box.x && op.y === box.y && op.w === box.w && op.h === box.h);
  if (at < 0) fail('Could not find the logo on this poster.');
  if (job.logo) { scene.ops[at] = {...scene.ops[at], src: logoHref}; return scene; }
  scene.ops.splice(at, 1);
  const text = scene.regions.details;
  if (text && scene.footerBases?.text?.anchor?.x === .5) {
    const dx = scene.width / 2 - (text.x + text.w / 2);
    // A glyph's pen position can sit left of the inked box (side bearing): allow a line's height either side.
    const slack = text.h;
    const inside = op => op.kind === 'path' && op.matrix && op.matrix[4] >= text.x - slack && op.matrix[4] <= text.x + text.w + slack && op.matrix[5] >= text.y - 1 && op.matrix[5] <= text.y + text.h + 1;
    for (const op of scene.ops) if (inside(op)) op.matrix = [...op.matrix.slice(0, 4), op.matrix[4] + dx, op.matrix[5]];
  }
  return scene;
}
function logoDataUri(path) {
  const mime = {png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml'}[path.split('.').pop().toLowerCase()];
  if (!mime) fail('--logo takes a PNG, JPG or SVG file.');
  let bytes;
  try { bytes = readFileSync(path); } catch { fail(`--logo: cannot read ${path}`); }
  return `data:${mime};base64,${bytes.toString('base64')}`;
}
const poster = phase => brand(createPosterScene({...project.state, ...project.drafts[job.treatment], phase}));

const still = poster(0);
writeFileSync(join(job.work, 'poster.svg'), posterSVG(still));
const seconds = posterLoopSeconds(project.state.motionCurve);
const frames = job.video ? Math.round(seconds * job.fps) : 0;
if (frames) {
  // Frames name the photo by file; the rasterizer runs in the work folder.
  if (image) writeFileSync(join(job.work, image.file), image.bytes);
  const href = image ? `href="${image.asset.src}"` : '';
  for (let i = 0; i < frames; i++) {
    let svg = posterSVG(poster(i / frames));
    if (image) svg = svg.split(href).join(`href="${image.file}"`);
    writeFileSync(join(job.work, `f${String(i).padStart(5, '0')}.svg`), svg);
  }
}
console.log(JSON.stringify({width: still.width, height: still.height, seconds, frames}));
