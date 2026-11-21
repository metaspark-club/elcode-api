import { z } from 'zod';
import { createBody, createPath, operationPath } from '../ai-integration/operations.schemas.js';

export type ApiSchemaName =
  'api-operation-created' | 'api-operation' | 'api-error' | 'api-health-live' | 'api-health-ready';

export interface ApiRoute {
  method: 'get' | 'post';
  path: string;
  operationId: string;
  summary: string;
  tag: 'Operations' | 'Health';
  params?: z.ZodObject<Record<string, z.ZodType>>;
  body?: z.ZodType;
  responses: Readonly<Record<number, ApiSchemaName>>;
}

// Body parsing precedes routing, even for GET and body-less POST requests.
const parserErrors = {
  400: 'api-error',
  413: 'api-error',
  415: 'api-error',
  500: 'api-error',
} as const;

export const routes: readonly ApiRoute[] = [
  {
    method: 'post',
    path: '/brands/{brandId}/operations',
    operationId: 'createOperation',
    summary: 'Create a system.echo operation',
    tag: 'Operations',
    params: createPath,
    body: createBody,
    responses: {
      202: 'api-operation-created',
      ...parserErrors,
      404: 'api-error',
      409: 'api-error',
    },
  },
  {
    method: 'get',
    path: '/brands/{brandId}/operations/{operationId}',
    operationId: 'getOperation',
    summary: 'Read an operation and its proposal',
    tag: 'Operations',
    params: operationPath,
    responses: { 200: 'api-operation', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/operations/{operationId}/cancel',
    operationId: 'cancelOperation',
    summary: 'Cancel an unfinished operation',
    tag: 'Operations',
    params: operationPath,
    responses: { 200: 'api-operation', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'get',
    path: '/health',
    operationId: 'getHealth',
    summary: 'Check API liveness',
    tag: 'Health',
    responses: { 200: 'api-health-live', ...parserErrors },
  },
  {
    method: 'get',
    path: '/health/live',
    operationId: 'getLiveness',
    summary: 'Check API liveness',
    tag: 'Health',
    responses: { 200: 'api-health-live', ...parserErrors },
  },
  {
    method: 'get',
    path: '/health/ready',
    operationId: 'getReadiness',
    summary: 'Check Postgres, Redis and S3 readiness',
    tag: 'Health',
    responses: { 200: 'api-health-ready', ...parserErrors, 503: 'api-error' },
  },
];
