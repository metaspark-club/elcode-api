import { z } from 'zod';
import {
  createFactBody,
  updateFactBody,
  factActionBody,
  factsPath,
  factPath,
} from '../knowledge/facts.schemas.js';
import { createBody, createPath, operationPath } from '../ai-integration/operations.schemas.js';
import { createBrandBody } from '../brands/brands.schemas.js';
import {
  answerPath,
  answersPath,
  saveAnswerBody,
  publishBody,
  reviewBody,
  sectionPath,
  versionPath,
} from '../strategy/strategy.schemas.js';
import type { ApiSchemaName } from './api-schemas.js';

export interface ApiRoute {
  method: 'get' | 'post' | 'put';
  path: string;
  operationId: string;
  summary: string;
  tag: 'Brands' | 'Strategy' | 'Facts' | 'Operations' | 'Health';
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
    method: 'get',
    path: '/brands/{brandId}/facts',
    operationId: 'listFacts',
    summary: "List a brand's current facts",
    tag: 'Facts',
    params: factsPath,
    responses: { 200: 'api-fact-list', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/facts',
    operationId: 'createFact',
    summary: 'Add a fact as a user statement',
    tag: 'Facts',
    params: factsPath,
    body: createFactBody,
    responses: { 201: 'api-fact', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'put',
    path: '/brands/{brandId}/facts/{factId}',
    operationId: 'updateFact',
    summary: 'Save a new revision of a fact',
    tag: 'Facts',
    params: factPath,
    body: updateFactBody,
    responses: { 200: 'api-fact', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/facts/{factId}/confirm',
    operationId: 'confirmFact',
    summary: 'Confirm a fact',
    tag: 'Facts',
    params: factPath,
    body: factActionBody,
    responses: { 200: 'api-fact', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/facts/{factId}/retire',
    operationId: 'retireFact',
    summary: 'Retire a fact',
    tag: 'Facts',
    params: factPath,
    body: factActionBody,
    responses: { 200: 'api-fact', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/facts/{factId}/restore',
    operationId: 'restoreFact',
    summary: 'Restore a retired fact as unconfirmed',
    tag: 'Facts',
    params: factPath,
    body: factActionBody,
    responses: { 200: 'api-fact', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'get',
    path: '/brands/{brandId}/strategy/package',
    operationId: 'getStrategyPackage',
    summary: 'Read section reviews and publish blockers for the working draft',
    tag: 'Strategy',
    params: answersPath,
    responses: { 200: 'api-strategy-package', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/strategy/sections/{sectionId}/review',
    operationId: 'reviewStrategySection',
    summary: 'Review a section at exact answer revisions',
    tag: 'Strategy',
    params: sectionPath,
    body: reviewBody,
    responses: {
      200: 'api-strategy-section-review',
      ...parserErrors,
      404: 'api-error',
      409: 'api-error',
    },
  },
  {
    method: 'post',
    path: '/brands/{brandId}/strategy/versions',
    operationId: 'publishStrategyVersion',
    summary: 'Publish a fixed strategy package version',
    tag: 'Strategy',
    params: answersPath,
    body: publishBody,
    responses: { 201: 'api-strategy-version', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
  {
    method: 'get',
    path: '/brands/{brandId}/strategy/versions',
    operationId: 'listStrategyVersions',
    summary: 'List published strategy package versions, newest first',
    tag: 'Strategy',
    params: answersPath,
    responses: { 200: 'api-strategy-version-list', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'get',
    path: '/brands/{brandId}/strategy/versions/{versionNumber}',
    operationId: 'getStrategyVersion',
    summary: 'Read a fixed strategy package version',
    tag: 'Strategy',
    params: versionPath,
    responses: { 200: 'api-strategy-version', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'get',
    path: '/brands',
    operationId: 'listBrands',
    summary: 'List every brand in the workspace',
    tag: 'Brands',
    responses: { 200: 'api-brand-list', ...parserErrors },
  },
  {
    method: 'post',
    path: '/brands',
    operationId: 'createBrand',
    summary: 'Create a brand from its name',
    tag: 'Brands',
    body: createBrandBody,
    responses: { 201: 'api-brand', ...parserErrors, 409: 'api-error' },
  },
  {
    method: 'get',
    path: '/strategy/questions',
    operationId: 'getStrategyQuestions',
    summary: 'List the strategy questions, section by section',
    tag: 'Strategy',
    responses: { 200: 'api-strategy-questions', ...parserErrors },
  },
  {
    method: 'get',
    path: '/brands/{brandId}/strategy/answers',
    operationId: 'listStrategyAnswers',
    summary: "List a brand's current strategy answers",
    tag: 'Strategy',
    params: answersPath,
    responses: { 200: 'api-strategy-answers', ...parserErrors, 404: 'api-error' },
  },
  {
    method: 'put',
    path: '/brands/{brandId}/strategy/answers/{questionId}',
    operationId: 'saveStrategyAnswer',
    summary: 'Save a new revision of a strategy answer',
    tag: 'Strategy',
    params: answerPath,
    body: saveAnswerBody,
    responses: { 200: 'api-strategy-answer', ...parserErrors, 404: 'api-error', 409: 'api-error' },
  },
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
