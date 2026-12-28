import express from 'express';

/**
 * JSON body of up to 1 MB, for the routes that need more than the app-wide limit. Mount it after the session and
 * permission checks, in a router that goes before the app-wide parser: nobody without a session makes the server
 * read a large body.
 */
export const largeJson = express.json({ limit: '1mb' });
