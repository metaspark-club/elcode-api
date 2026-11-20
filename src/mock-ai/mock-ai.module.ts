import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import pino from 'pino';
import type { DestinationStream } from 'pino';
import { MOCK_CLOCK } from './clock.js';
import { MOCK_CONFIG } from './config.js';
import type { MockAiConfig } from './config.js';
import { MockAiController } from './controller.js';
import { MockAiService } from './service.js';
import { MockAiStore } from './store.js';

export const MOCK_LOGGER = Symbol('MOCK_LOGGER');

@Module({})
export class MockAiModule {
  static register(config: MockAiConfig, stream?: DestinationStream): DynamicModule {
    return {
      module: MockAiModule,
      controllers: [MockAiController],
      providers: [
        { provide: MOCK_CONFIG, useValue: config },
        { provide: MOCK_CLOCK, useValue: { now: () => performance.now() } },
        {
          provide: MOCK_LOGGER,
          useFactory: () => pino({ level: config.LOG_LEVEL }, stream ?? process.stdout),
        },
        MockAiService,
        MockAiStore,
      ],
      exports: [MOCK_CONFIG, MOCK_LOGGER],
    };
  }
}
