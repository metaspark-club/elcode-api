import { Body, Controller, Get, Inject, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { MockAiService } from './service.js';
import { assertEchoRequest } from './validation.js';

@Controller('v1/operations')
export class MockAiController {
  constructor(@Inject(MockAiService) private readonly service: MockAiService) {}

  @Post()
  submit(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    assertEchoRequest(body);
    const { submission, dropConnection } = this.service.submit(body);
    if (dropConnection) {
      response.destroy();
      return;
    }
    response.status(submission.created ? 201 : 200);
    return submission;
  }

  @Get(':id')
  status(@Param('id') id: string) {
    return this.service.status(id);
  }

  @Get(':id/result')
  result(@Param('id') id: string) {
    return this.service.result(id);
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    response.status(200);
    return this.service.cancel(id);
  }
}
