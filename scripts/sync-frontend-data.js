// Batch 5 data sync: align backend DB data with the current frontend.
//
// SAFETY:
// - Default is DRY RUN: prints the plan, connects to nothing, changes nothing.
// - To actually apply:  SYNC_CONFIRM=YES node scripts/sync-frontend-data.js --apply
//   (DATABASE_URL must be set in environment or backend/.env)
// - Idempotent: safe to re-run; gallery events are upserted by title and
//   their photos are replaced with the frontend gallery.json set.
// - Runs in a single transaction; any error rolls everything back.
//
// What it fixes:
// 1. Profile email typo raselmahud6757 -> raselmahmud6757
// 2. SatelliteNet/CNN-LSTM project: clear broken GitHub link, set IEEE paper link
// 3. NeuroFusion project: clear profile-only GitHub link
// 4. ResearchGate social URL -> site slug
// 5. cv_download_url -> current CV Drive link
// 6. Gallery sync from ../frontend/assets/data/gallery.json (10 events/33 photos)
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const APPLY = process.argv.includes('--apply');
const CONFIRMED = process.env.SYNC_CONFIRM === 'YES';
const GALLERY_PATH = path.join(__dirname, '..', '..', 'frontend', 'assets', 'data', 'gallery.json');
const CV_URL = 'https://drive.google.com/file/d/1ezs8hs6v_8_XickPu8nDRnsOSmf9bYvE/view?usp=sharing';
const IEEE_URL = 'https://ieeexplore.ieee.org/document/11172239';
const RG_URL = 'https://www.researchgate.net/profile/Rashel-Mahmud-Rabbi';

function loadGallery() {
  if (!fs.existsSync(GALLERY_PATH)) {
    throw new Error('gallery.json not found at ' + GALLERY_PATH);
  }
  const events = JSON.parse(fs.readFileSync(GALLERY_PATH, 'utf8'));
  if (!Array.isArray(events) || !events.length) throw new Error('gallery.json is empty/invalid');
  return events;
}

async function main() {
  const events = loadGallery();
  const photoCount = events.reduce((n, e) => n + (e.photos || []).length, 0);
  console.log(`Gallery source: ${events.length} events, ${photoCount} photos`);
  console.log('Planned fixes: email typo, SatelliteNet link, NeuroFusion link,');
  console.log('ResearchGate slug, cv_download_url, gallery sync (upsert by title).');

  if (!APPLY) {
    console.log('\nDRY RUN - nothing changed. To apply:');
    console.log('  SYNC_CONFIRM=YES node scripts/sync-frontend-data.js --apply');
    return;
  }
  if (!CONFIRMED) {
    console.error('Refusing to apply: set SYNC_CONFIRM=YES as well as --apply.');
    process.exit(1);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set (checked process.env and .env).');
    process.exit(1);
  }

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');

    let r = await client.query(
      `UPDATE site_settings SET email = 'raselmahmud6757@gmail.com'
       WHERE id = 1 AND email = 'raselmahud6757@gmail.com'`);
    console.log('email typo fixed rows:', r.rowCount);

    r = await client.query(
      `UPDATE site_settings SET social_researchgate = $1, cv_download_url = $2
       WHERE id = 1 AND (social_researchgate IS DISTINCT FROM $1 OR cv_download_url IS DISTINCT FROM $2)`,
      [RG_URL, CV_URL]);
    console.log('researchgate/cv updated rows:', r.rowCount);

    r = await client.query(
      `UPDATE projects SET github_link = '', paper_link = $1
       WHERE title ILIKE '%satellitenet%' OR github_link ILIKE '%CNN-LSTM%'`,
      [IEEE_URL]);
    console.log('SatelliteNet link fixed rows:', r.rowCount);

    r = await client.query(
      `UPDATE projects SET github_link = ''
       WHERE title ILIKE '%neurofusion%'
         AND github_link ~ '^https://github\\.com/rashelmahmudrabbi/?$'`);
    console.log('NeuroFusion link cleared rows:', r.rowCount);

    let eventsUpserted = 0;
    let photosWritten = 0;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      const existing = await client.query(
        'SELECT id FROM gallery_events WHERE title = $1 ORDER BY id ASC LIMIT 1', [e.title]);
      let eventId;
      if (existing.rows.length) {
        eventId = existing.rows[0].id;
        await client.query(
          `UPDATE gallery_events SET year = $1, category = $2, venue = $3, date = $4, sort_order = $5
           WHERE id = $6`,
          [e.year || '', e.category || '', e.venue || '', e.date || '', i, eventId]);
      } else {
        const ins = await client.query(
          `INSERT INTO gallery_events (sort_order, title, year, category, venue, date)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [i, e.title, e.year || '', e.category || '', e.venue || '', e.date || '']);
        eventId = ins.rows[0].id;
      }
      eventsUpserted++;
      // Replace photo set for this event (idempotent end state).
      await client.query('DELETE FROM gallery_photos WHERE event_id = $1', [eventId]);
      const photos = e.photos || [];
      for (let j = 0; j < photos.length; j++) {
        await client.query(
          'INSERT INTO gallery_photos (sort_order, event_id, src, caption) VALUES ($1, $2, $3, $4)',
          [j, eventId, photos[j].src || '', photos[j].caption || '']);
        photosWritten++;
      }
      console.log(`gallery event "${e.title}": ${photos.length} photos`);
    }
    console.log(`gallery synced: ${eventsUpserted} events, ${photosWritten} photos`);

    await client.query('COMMIT');
    console.log('Done. All changes committed.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Failed, rolled back:', err.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
