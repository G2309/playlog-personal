import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIgdbClient } from './lib/igdb.mjs';
import { compareScored, isHighConfidence, isSameWork, scoreCandidate } from './lib/score.mjs';
import { createSteamGridDbClient } from './lib/steamgriddb.mjs';
import { createTheGamesDbClient } from './lib/thegamesdb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GAMES_PATH = path.join(ROOT, 'games.json');
const METADATA_PATH = path.join(ROOT, 'metadata.json');
const REQUIRED_ENV = ['IGDB_CLIENT_ID', 'IGDB_CLIENT_SECRET'];
const CLOSE_MARGIN = 0.06;

function readEnv() {
  return {
    igdbClientId: process.env.IGDB_CLIENT_ID?.trim() ?? '',
    igdbClientSecret: process.env.IGDB_CLIENT_SECRET?.trim() ?? '',
    theGamesDbApiKey: process.env.THEGAMESDB_API_KEY?.trim() ?? '',
    steamGridDbApiKey: process.env.STEAMGRIDDB_API_KEY?.trim() ?? ''
  };
}

function missingEnvNames(env) {
  const mapping = {
    IGDB_CLIENT_ID: env.igdbClientId,
    IGDB_CLIENT_SECRET: env.igdbClientSecret
  };
  return REQUIRED_ENV.filter((name) => !mapping[name]);
}

async function writeJsonAtomic(filePath, value) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function readGames() {
  const raw = await readFile(GAMES_PATH, 'utf8');
  const data = JSON.parse(raw);
  return Array.isArray(data) ? data : [];
}

function searchTitle(game) {
  return String(game.titleOverride || game.title || '').trim();
}

function sortCandidates(scored) {
  return [...scored].sort(compareScored);
}

function candidateSummary({ candidate, result }) {
  return {
    title: candidate.title,
    year: candidate.year ?? null,
    platforms: candidate.platforms ?? [],
    regions: candidate.regions ?? [],
    source: candidate.source,
    confidence: result.confidence
  };
}

async function resolveCover(top, game, steamGridClient) {
  if (top.candidate.cover) return top.candidate.cover;
  if (!steamGridClient) return null;
  try {
    return await steamGridClient.findCover(top.candidate.title);
  } catch (error) {
    console.error(`SteamGridDB falló para ${game.id}: ${error.message}`);
    return null;
  }
}

async function processGame(game, clients, steamGridClient) {
  const title = searchTitle(game);
  if (!game?.id || !title) return { status: 'vacio' };

  const searchGame = { ...game, title: title };
  const scored = [];

  try {
    const candidates = await clients.igdb.search(title);
    for (const candidate of candidates) {
      scored.push({ candidate, result: scoreCandidate(searchGame, candidate) });
    }
  } catch (error) {
    console.error(`IGDB falló para ${game.id}: ${error.message}`);
  }

  if (clients.theGamesDb) {
    try {
      const candidates = await clients.theGamesDb.search(title);
      for (const candidate of candidates) {
        scored.push({ candidate, result: scoreCandidate(searchGame, candidate) });
      }
    } catch (error) {
      console.error(`TheGamesDB falló para ${game.id}: ${error.message}`);
    }
  }

  if (scored.length === 0) {
    console.log(`sin coincidencias: ${game.id} (${title})`);
    return { status: 'vacio' };
  }

  const sorted = sortCandidates(scored);
  const top = sorted[0];
  const rivals = sorted.filter((item) => !isSameWork(top, item));
  const rival = rivals.find((item) => item.result.confidence >= 0.75) ?? null;
  const close = Boolean(rival && top.result.confidence - rival.result.confidence < CLOSE_MARGIN);

  if (!isHighConfidence(top.result) || close) {
    const detail = rival
      ? `${top.candidate.title} (${top.result.confidence}) vs ${rival.candidate.title} (${rival.result.confidence})`
      : `${top.candidate.title} (${top.result.confidence})`;
    console.log(`revisar: ${game.id} (${title}) — ${detail}`);
    return { status: 'revisar' };
  }

  const cover = await resolveCover(top, game, steamGridClient);
  const entry = {
    title: top.candidate.title,
    year: top.candidate.year ?? null,
    genres: top.candidate.genres ?? [],
    cover,
    source: top.candidate.source,
    confidence: top.result.confidence,
    candidates: sorted.slice(0, 5).map(candidateSummary)
  };
  console.log(`ok: ${game.id} -> ${entry.title} [${entry.source}, confianza ${entry.confidence}]`);
  return { status: 'ok', entry };
}

async function main() {
  const env = readEnv();
  const missing = missingEnvNames(env);
  if (missing.length > 0) {
    console.error(`Faltan variables de entorno: ${missing.join(', ')}.`);
    console.error('Configúralas en el entorno (ver .env.example) para generar metadatos.');
    await writeJsonAtomic(METADATA_PATH, {});
    console.log('Se escribió metadata.json vacío para no romper el build.');
    return;
  }

  if (!env.theGamesDbApiKey) {
    console.warn('THEGAMESDB_API_KEY no definida: se omite TheGamesDB.');
  }

  if (!env.steamGridDbApiKey) {
    console.warn('STEAMGRIDDB_API_KEY no definida: se omite el arte alternativo.');
  }

  let games;
  try {
    games = await readGames();
  } catch {
    console.error('No se pudo leer games.json; se escribió metadata.json vacío.');
    await writeJsonAtomic(METADATA_PATH, {});
    return;
  }

  const clients = {
    igdb: createIgdbClient(env.igdbClientId, env.igdbClientSecret),
    theGamesDb: env.theGamesDbApiKey ? createTheGamesDbClient(env.theGamesDbApiKey) : null
  };
  const steamGridClient = env.steamGridDbApiKey
    ? createSteamGridDbClient(env.steamGridDbApiKey)
    : null;

  const metadata = {};
  for (const game of games) {
    const outcome = await processGame(game, clients, steamGridClient);
    if (outcome.status === 'ok') metadata[game.id] = outcome.entry;
  }

  await writeJsonAtomic(METADATA_PATH, metadata);
  console.log(`Metadatos generados: ${Object.keys(metadata).length} de ${games.length} juegos.`);
}

main().catch(async (error) => {
  console.error(`Error al generar metadatos: ${error.message || 'error desconocido'}`);
  await writeJsonAtomic(METADATA_PATH, {}).catch(() => {});
});
