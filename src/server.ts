import { createApp } from './app.js';
import { createMissingDiagnostics } from './assessments/diagnostic.js';
import { deleteStaleUnverifiedAccounts } from './auth/cleanup.js';
import { addMissingBadges } from './badges/badges.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { requestEndorsements } from './decks/endorsements.js';
import { deleteUnusedImages } from './images/usage.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

createApp(config, pool).listen(config.port, () => {
  console.log(`Memora API on http://localhost:${config.port}`);
  if (!config.mail) console.warn('No mail server configured: the codes are shown in this console (development only).');
});

// The catalog of badges can grow without touching the database by hand.
addMissingBadges(pool).catch((err) => console.error('Badge catalog failed:', err));

// Once a day: remove step-1 accounts never verified within 7 days (preloaded roster accounts are kept).
const cleanUp = () =>
  deleteStaleUnverifiedAccounts(pool, new Date())
    .then((count) => count > 0 && console.log(`Deleted ${count} unverified accounts older than 7 days.`))
    .catch((err) => console.error('Unverified account cleanup failed:', err));
// At start and once a day: endorsement requests of decks shared before that rule or before joining the section.
const requestMissing = () =>
  requestEndorsements(pool)
    .then((count) => count > 0 && console.log(`Created ${count} missing endorsement requests.`))
    .catch((err) => console.error('Endorsement requests failed:', err));
// At start and once a day: images that no card uses any more, or that were uploaded and never used.
const deleteImages = () =>
  deleteUnusedImages(pool)
    .then((count) => count > 0 && console.log(`Deleted ${count} unused images.`))
    .catch((err) => console.error('Unused image cleanup failed:', err));
// At start and once a day: the diagnostic of the decks saved before it existed.
const createDiagnostics = () =>
  createMissingDiagnostics(pool)
    .then((count) => count > 0 && console.log(`Created ${count} missing diagnostics.`))
    .catch((err) => console.error('Diagnostics failed:', err));
const daily = () => {
  void cleanUp();
  void deleteImages();
  void requestMissing();
  void createDiagnostics();
};
daily();
setInterval(daily, 24 * 60 * 60 * 1000).unref();
