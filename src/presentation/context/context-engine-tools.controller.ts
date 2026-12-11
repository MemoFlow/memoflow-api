import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ExecuteJobToolUseCase } from '../../application/context/execute-job-tool.use-case';
import { ListJobToolsUseCase } from '../../application/context/list-job-tools.use-case';
import { ContextEngineServiceGuard } from './context-engine-service.guard';
import {
  ConnectorToolDto,
  ConnectorToolResultDto,
} from './dto/connector-tool.dto';
import { ExecuteJobToolDto } from './dto/execute-job-tool.dto';

/**
 * Optional internal tool gateway for the context engine (n8n): it keeps
 * orchestrating the gather over RabbitMQ and, in gateway mode, sends its
 * connector tool calls here to run via Composio (in direct mode it calls
 * Composio itself and never uses these routes). Service-key auth (not a user JWT), excluded from
 * Swagger like other internal routes, and throttled in its own bucket.
 * Error codes: 401 bad key, 403 provider/tool not allowed, 404 unknown job,
 * 409 job not gathering, 429 tool budget used up, 502 provider failed,
 * 503 gateway not configured, 504 provider timed out.
 */
@ApiExcludeController()
@UseGuards(ContextEngineServiceGuard)
@Controller('internal/context/jobs/:jobId/tools')
export class ContextEngineToolsController {
  constructor(
    private readonly listJobTools: ListJobToolsUseCase,
    private readonly executeJobTool: ExecuteJobToolUseCase,
  ) {}

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get()
  async list(@Param('jobId') jobId: string): Promise<ConnectorToolDto[]> {
    const tools = await this.listJobTools.execute(jobId);
    return tools.map((t) => ConnectorToolDto.fromDomain(t));
  }

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('execute')
  @HttpCode(200)
  async execute(
    @Param('jobId') jobId: string,
    @Body() dto: ExecuteJobToolDto,
  ): Promise<ConnectorToolResultDto> {
    const result = await this.executeJobTool.execute({
      jobId,
      provider: dto.provider,
      tool: dto.tool,
      arguments: dto.arguments,
    });
    return ConnectorToolResultDto.fromDomain(result);
  }
}
