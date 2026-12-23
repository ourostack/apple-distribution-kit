import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { PNG } from "pngjs";
import type { AppStoreConnectClient } from "./asc.js";

/**
 * Every App Store screenshot set shows different pictures. Spoonjoy's iPhone Duo listing once carried two pictures
 * twice, each at the inner screen's size and again at the outer's, because App Store Connect keeps both in one set.
 *
 * Pictures are compared as 48x48 colour thumbnails, so size and shape make no difference, and a repeat must match twice:
 * - in colour: the mean difference, as a share of how much the colours vary, so dark pictures aren't all alike. That
 *   listing's repeats score 0.06 and 0.11.
 * - in pattern: 1 less the mean structural similarity (SSIM) of 8x8 tiles, so two white pages in one frame aren't alike
 *   either. The repeats score up to 0.25, and Ouro MD's plan and stall list, 0.07 apart in colour, score 0.31.
 * The pictures are in test/fixtures/screenshots.
 */
const SIDE = 48;
const TILE = 8;
const SAME_COLOUR = 0.15;
const SAME_PATTERN = 0.28;

export interface Screenshot { name: string; png: Buffer }

function thumbnail(png: Buffer): Float64Array {
  const { width, height, data } = PNG.sync.read(png);
  const sums = new Float64Array(SIDE * SIDE * 3);
  const counts = new Float64Array(SIDE * SIDE);
  // A few pixels a cell are enough at this size, and every pixel of a 6-megapixel picture is slow.
  const step = Math.max(1, Math.floor(Math.min(width, height) / (SIDE * 8)));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const cell = Math.floor((y * SIDE) / height) * SIDE + Math.floor((x * SIDE) / width);
      for (let c = 0; c < 3; c += 1) sums[cell * 3 + c]! += data[(y * width + x) * 4 + c]!;
      counts[cell]! += 1;
    }
  }
  return sums.map((sum, index) => sum / counts[Math.floor(index / 3)]!);
}

const mean = (values: Float64Array): number => values.reduce((sum, value) => sum + value, 0) / values.length;

/** How much a thumbnail's colours vary, each of red, green and blue around its own mean. */
function contrast(cells: Float64Array): number {
  const middle = [0, 1, 2].map((c) => mean(cells.filter((_, index) => index % 3 === c)));
  return Math.sqrt(mean(cells.map((value, index) => (value - middle[index % 3]!) ** 2)));
}

/** A thumbnail's brightness, tile by tile. */
function tiles(cells: Float64Array): Float64Array[] {
  const across = SIDE / TILE;
  const cut = Array.from({ length: across ** 2 }, () => new Float64Array(TILE ** 2));
  for (let cell = 0; cell < SIDE ** 2; cell += 1) {
    const [x, y] = [cell % SIDE, Math.floor(cell / SIDE)];
    cut[Math.floor(y / TILE) * across + Math.floor(x / TILE)]![(y % TILE) * TILE + (x % TILE)] = mean(cells.subarray(cell * 3, cell * 3 + 3));
  }
  return cut;
}

/** SSIM of two tiles, with its usual constants for 8-bit pictures. */
function similarity(a: Float64Array, b: Float64Array): number {
  const [middleA, middleB] = [mean(a), mean(b)];
  const together = (x: Float64Array, middleX: number, y: Float64Array, middleY: number) => mean(x.map((value, index) => (value - middleX) * (y[index]! - middleY)));
  return ((2 * middleA * middleB + 6.5) * (2 * together(a, middleA, b, middleB) + 58.5))
    / ((middleA ** 2 + middleB ** 2 + 6.5) * (together(a, middleA, a, middleA) + together(b, middleB, b, middleB) + 58.5));
}

/** The pairs in one set that a person would take for the same picture, as "a and b". */
export function repeatedScreenshots(set: readonly Screenshot[]): string[] {
  const seen = set.map(({ name, png }) => {
    const cells = thumbnail(png);
    return { name, cells, contrast: contrast(cells), tiles: tiles(cells) };
  });
  return seen.flatMap((a, index) => seen.slice(index + 1)
    .filter((b) => mean(a.cells.map((value, cell) => Math.abs(value - b.cells[cell]!))) <= (SAME_COLOUR * (a.contrast + b.contrast)) / 2
      && 1 - mean(Float64Array.from(a.tiles, (tile, at) => similarity(tile, b.tiles[at]!))) <= SAME_PATTERN)
    .map((b) => `${a.name} and ${b.name}`));
}

/** Every folder of PNGs under `root`, each one a screenshot set. */
export async function screenshotFolders(root: string): Promise<{ set: string; shots: Screenshot[] }[]> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith(".png"));
  const folders = [...new Set(files.map((entry) => entry.parentPath))].sort();
  return Promise.all(folders.map(async (folder) => ({
    set: relative(root, folder) || ".",
    shots: await Promise.all(files.filter((entry) => entry.parentPath === folder).map(({ name }) => name).sort()
      .map(async (name) => ({ name, png: await readFile(join(folder, name)) })))
  })));
}

interface Row { id: string; attributes: Record<string, unknown>; relationships?: { appScreenshots?: { data?: { id: string }[] } } }

/**
 * The repeats in a version's own sets on App Store Connect, one line a pair. Apple's picture service draws each one
 * small. A screenshot it has not drawn yet has no address, and is left for the next run.
 */
export async function repeatedOnAppStore(client: AppStoreConnectClient, localization: { id: string; language: string }, fetchPicture: typeof fetch = fetch): Promise<string[]> {
  const body = await client.get(`/v1/appStoreVersionLocalizations/${localization.id}/appScreenshotSets`, { include: "appScreenshots", limit: "50", "limit[appScreenshots]": "50" }) as { data: Row[]; included?: Row[] };
  const shots = new Map((body.included ?? []).map((row) => [row.id, row.attributes as { fileName: string; imageAsset?: { templateUrl: string } }]));
  const sets = await Promise.all(body.data.map(async (set) => {
    const drawn = (set.relationships?.appScreenshots?.data ?? []).flatMap(({ id }) => {
      const shot = shots.get(id);
      return shot?.imageAsset ? [{ name: shot.fileName, url: shot.imageAsset.templateUrl.replace("{w}x{h}bb.{f}", "400x400bb.png") }] : [];
    });
    const pictures = await Promise.all(drawn.map(async ({ name, url }) => {
      const answer = await fetchPicture(url);
      if (!answer.ok) throw new Error(`Apple's picture service answered ${answer.status} for the screenshot ${name}`);
      return { name, png: Buffer.from(await answer.arrayBuffer()) };
    }));
    return repeatedScreenshots(pictures).map((pair) => `${pair} (${set.attributes.screenshotDisplayType}, ${localization.language})`);
  }));
  return sets.flat();
}
