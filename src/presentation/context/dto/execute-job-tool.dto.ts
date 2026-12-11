import { ApiProperty } from '@nestjs/swagger';
import {
  IsEnum,
  IsObject,
  IsString,
  MaxLength,
  MinLength,
  ValidateBy,
} from 'class-validator';
import { ConnectorProvider } from '../../../domain/connectors/connector-provider';

/** Max JSON-serialized size of a tool call's `arguments`. */
export const MAX_TOOL_ARGUMENTS_BYTES = 16 * 1024;

export function isWithinArgumentsLimit(value: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') <=
      MAX_TOOL_ARGUMENTS_BYTES
    );
  } catch {
    return false;
  }
}

export class ExecuteJobToolDto {
  @ApiProperty({ enum: ConnectorProvider, example: ConnectorProvider.Github })
  @IsEnum(ConnectorProvider)
  provider: ConnectorProvider;

  @ApiProperty({
    description: 'Tool name from the list endpoint',
    example: 'GITHUB_GET_A_REPOSITORY',
    maxLength: 200,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  tool: string;

  @ApiProperty({
    description: "The tool's arguments, per its input schema",
    type: 'object',
    additionalProperties: true,
    example: { owner: 'octocat', repo: 'hello-world' },
  })
  @IsObject()
  @ValidateBy({
    name: 'maxArgumentsSize',
    validator: {
      validate: isWithinArgumentsLimit,
      defaultMessage: () =>
        `arguments must be at most ${MAX_TOOL_ARGUMENTS_BYTES} bytes as JSON`,
    },
  })
  arguments: Record<string, unknown>;
}
