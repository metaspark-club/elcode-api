import { z } from 'zod';
import type { Express, Request, Response, NextFunction } from 'express';
import { routes } from '../src/openapi/routes.js';
import { apiSchemaErrors } from './api-schema-validator.js';

const routeTable = z.array(
  z
    .object({
      route: z
        .object({
          path: z.union([z.string(), z.array(z.string())]),
          methods: z.record(z.string(), z.boolean()),
        })
        .optional(),
    })
    .loose(),
);

/** Inspect the initialized Express router, including all controller aliases. */
export function registeredRoutes(instance: unknown): string[] {
  // Express apps and routers are callable functions with attached properties.
  if (typeof instance !== 'function') throw new Error('Expected an Express app');
  const router: unknown = Reflect.get(instance, 'router');
  if (typeof router !== 'function') throw new Error('Expected an initialized Express router');
  return routeTable
    .parse(Reflect.get(router, 'stack'))
    .flatMap(({ route }) => {
      if (!route) return [];
      // Nest's all-method fallback handles unknown URLs; it is not a controller endpoint.
      if (route.path === '/{*splat}' && Object.keys(route.methods).length > 1) return [];
      const paths = Array.isArray(route.path) ? route.path : [route.path];
      return paths.flatMap((path) =>
        Object.entries(route.methods)
          .filter(([, enabled]) => enabled)
          .map(([method]) => `${method} ${path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`),
      );
    })
    .sort();
}

/** Observe real responses without throwing assertions inside the HTTP handler. */
export function captureContractResponses(instance: Express) {
  const responses: { method: string; path: string; status: number; body: unknown }[] = [];
  instance.use((req: Request, res: Response, next: NextFunction) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      responses.push({
        method: req.method.toLowerCase(),
        path: req.path,
        status: res.statusCode,
        body,
      });
      return json(body);
    };
    next();
  });
  return () => {
    for (const response of responses) {
      const route = routes.find(
        (entry) =>
          entry.method === response.method &&
          new RegExp(
            `^${entry.path.replaceAll('.', '\\.').replace(/\{[^}]+\}/g, '[^/]+')}/?$`,
          ).test(response.path),
      );
      // Test-only endpoints and intentionally missing routes are outside the registry.
      if (!route) continue;
      const name = route.responses[response.status];
      if (!name)
        throw new Error(`Undocumented ${String(response.status)} for ${route.operationId}`);
      if (typeof name !== 'string') throw new Error(`Unexpected JSON for ${route.operationId}`);
      expect({ route: route.operationId, errors: apiSchemaErrors(name, response.body) }).toEqual({
        route: route.operationId,
        errors: [],
      });
    }
  };
}
