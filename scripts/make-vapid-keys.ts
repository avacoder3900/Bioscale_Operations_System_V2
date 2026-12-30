/**
 * Prints a new VAPID key pair for phone notifications (hub PRD 19 R1).
 *
 *   npx tsx scripts/make-vapid-keys.ts
 *
 * It writes nothing and calls nothing. A person copies the three lines into Vercel
 * (Production and Preview, different pairs) or a local .env. Changing the pair later
 * turns every phone's notifications off until each person taps Turn On again.
 * VAPID_PRIVATE_KEY is a secret: do not paste it into chat, a task or a commit.
 */
import webpush from 'web-push';

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('VAPID_SUBJECT=mailto:<an address someone reads>');
