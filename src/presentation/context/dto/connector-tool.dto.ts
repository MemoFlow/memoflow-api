import { ApiProperty } from '@nestjs/swagger';
import { ConnectorProvider } from '../../../domain/connectors/connector-provider';
import type {
  ConnectorToolResult,
  ConnectorToolSchema,
} from '../../../domain/connectors/connector-tool-gateway.port';

export class ConnectorToolDto {
  @ApiProperty({ example: 'GITHUB_GET_A_REPOSITORY' })
  name: string;

  @ApiProperty()
  description: string;

  @ApiProperty({ enum: ConnectorProvider })
  provider: ConnectorProvider;

  @ApiProperty({
    description: 'JSON Schema of the tool arguments',
    type: 'object',
    additionalProperties: true,
  })
  inputSchema: Record<string, unknown>;

  static fromDomain(tool: ConnectorToolSchema): ConnectorToolDto {
    const dto = new ConnectorToolDto();
    dto.name = tool.name;
    dto.description = tool.description;
    dto.provider = tool.provider;
    dto.inputSchema = tool.inputSchema;
    return dto;
  }
}

export class ConnectorToolResultDto {
  @ApiProperty()
  successful: boolean;

  @ApiProperty({
    description: 'Serialized provider output, cut to the configured byte cap',
  })
  data: string;

  @ApiProperty({ required: false })
  error?: string;

  @ApiProperty({ description: 'True when data was cut to the byte cap' })
  truncated: boolean;

  static fromDomain(result: ConnectorToolResult): ConnectorToolResultDto {
    const dto = new ConnectorToolResultDto();
    dto.successful = result.successful;
    dto.data = result.data;
    if (result.error !== undefined) dto.error = result.error;
    dto.truncated = result.truncated;
    return dto;
  }
}
