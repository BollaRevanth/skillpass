import { correlationIdHeader, getCorrelationId } from '@skillpass/shared';
import type { RequestHandler } from 'express';
import type { Provider } from '../repositories/provider-state.repository.js';
import type { MockProviderService } from '../services/mock-provider.service.js';

export function createMockProviderController(service: MockProviderService) {
  return {
    health: ((_request, response) => {
      response.json({ service: 'mock-providers', status: 'ok' });
    }) satisfies RequestHandler,
    getConfig: ((_request, response) => {
      response.json(service.getConfig());
    }) satisfies RequestHandler,
    configure: ((request, response) => {
      const config = service.configure(request.body);
      if (config) {
        response.json(config);
      } else {
        response.status(400).json({ error: 'Invalid provider configuration' });
      }
    }) satisfies RequestHandler,
    logs: ((_request, response) => {
      response.json({ logs: service.getLogs() });
    }) satisfies RequestHandler,
    receive(provider: Provider): RequestHandler {
      return async (request, response) => {
        const correlationId = getCorrelationId(request.get(correlationIdHeader));
        const abort = new AbortController();
        const onClose = () => abort.abort();
        response.once('close', onClose);
        try {
          const result = await service.receive(
            provider, request.body, request.get('X-SkillPass-Signature'), correlationId, abort.signal,
            { eventId: request.get('X-SkillPass-Event-Id'), timestamp: request.get('X-SkillPass-Timestamp') },
          );
          if ('disconnect' in result) {
            response.destroy();
            return;
          }
          response.set(correlationIdHeader, correlationId).status(result.status).json(result.body);
        } catch (error) {
          if (!abort.signal.aborted) throw error;
        } finally {
          response.off('close', onClose);
        }
      };
    },
  };
}
