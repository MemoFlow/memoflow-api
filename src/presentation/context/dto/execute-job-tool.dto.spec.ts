import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  ExecuteJobToolDto,
  MAX_TOOL_ARGUMENTS_BYTES,
} from './execute-job-tool.dto';

const errorsFor = (args: Record<string, unknown>) =>
  validateSync(
    plainToInstance(ExecuteJobToolDto, {
      provider: 'github',
      tool: 'GITHUB_GET_A_REPOSITORY',
      arguments: args,
    }),
  );

describe('ExecuteJobToolDto arguments size', () => {
  it('accepts small arguments', () => {
    expect(errorsFor({ a: 1 })).toHaveLength(0);
  });

  it('rejects arguments over 16 KB as JSON', () => {
    const errors = errorsFor({ blob: 'x'.repeat(MAX_TOOL_ARGUMENTS_BYTES) });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('arguments');
  });
});
