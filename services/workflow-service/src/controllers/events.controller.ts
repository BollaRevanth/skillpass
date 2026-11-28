import type { RequestHandler } from 'express';
import type { eventsService } from '../services/events.service.js';

export function eventsController(events: ReturnType<typeof eventsService>): RequestHandler {
  return (request, response) => {
    response.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    events.subscribe(request.actor, request.expiresAt, response);
  };
}
