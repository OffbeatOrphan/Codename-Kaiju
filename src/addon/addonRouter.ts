/**
 * The add-on's own routes, as a Player asks for them under an install link: its manifest and a title's stream list.
 * They answer as stremio-addon-sdk's `getRouter` did: JSON written as it is (no ETag), no Cache-Control, a list
 * that fails is a 500 with `{"err":"handler error"}`. A stream request may carry extra properties
 * (`/stream/movie/tt1/quality=4k.json`): the list is the same. Express decodes the id once (`tt1%3A1%3A2` is `tt1:1:2`).
 * Any other path, another resource's too, goes on to the next route.
 */
import express, { type Request, type Response } from 'express';
import { MANIFEST_PATH, STREAM_LIST_PATH } from './playerPaths.js';

/** The list can't be told now while Survey is on, as an indexer could not be asked: ask again later (503). */
export class AskAgainLater extends Error {
  constructor(readonly retryAfterS?: number) { super('Survey: an indexer could not be asked'); }
}

export interface AddonAnswers {
  /** The manifest, built for the request (its icon's address is the one the Player reached). */
  manifest: (req: Request) => object;
  /** A title's stream list: `type` is `movie` or `series`, `id` the decoded id (`tt1:1:2`). */
  streams: (type: string, id: string) => Promise<{ streams: unknown[] }>;
}

const sendJson = (res: Response, status: number, value: unknown) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
};

export function addonRouter(answers: AddonAnswers): express.Router {
  const router = express.Router();
  router.get(MANIFEST_PATH, (req, res) => { sendJson(res, 200, answers.manifest(req)); });
  router.get(STREAM_LIST_PATH, (req, res) => {
    answers.streams(req.params.type, req.params.id).then(
      (list) => { sendJson(res, 200, list); },
      (err) => {
        if (err instanceof AskAgainLater) {
          if (err.retryAfterS) res.setHeader('Retry-After', String(err.retryAfterS));
          sendJson(res, 503, { err: err.message });
          return;
        }
        console.error('❌ The stream list failed:', err);
        sendJson(res, 500, { err: 'handler error' });
      },
    );
  });
  return router;
}
