import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GetConnectionUseCase } from './application/connectors/get-connection.use-case';
import { InitiateConnectionUseCase } from './application/connectors/initiate-connection.use-case';
import { ListConnectionsUseCase } from './application/connectors/list-connections.use-case';
import { RevokeConnectionUseCase } from './application/connectors/revoke-connection.use-case';
import { SyncConnectionStatusUseCase } from './application/connectors/sync-connection-status.use-case';
import { CONNECTOR_CONNECTION_REPOSITORY } from './domain/connectors/connector-connection.repository';
import { CONNECTOR_GATEWAY } from './domain/connectors/connector-gateway.port';
import { CONNECTOR_TOOL_GATEWAY } from './domain/connectors/connector-tool-gateway.port';
import { ComposioClientProvider } from './infrastructure/connectors/composio-client.provider';
import { ComposioToolGateway } from './infrastructure/connectors/composio-tool.gateway';
import { ComposioGateway } from './infrastructure/connectors/composio.gateway';
import { ConnectorConnectionOrmEntity } from './infrastructure/persistence/connectors/connector-connection.orm-entity';
import { ConnectorConnectionTypeOrmRepository } from './infrastructure/persistence/connectors/connector-connection.typeorm.repository';
import { ConnectorsController } from './presentation/connectors/connectors.controller';
import { UsersModule } from './users.module';

/**
 * Branches: feature/connector-connections (roadmap item 7, branch 1) +
 * feature/connector-webhook (branch 2) — Composio-backed connector
 * connection references (PG), status via webhook + poll-on-read reconcile,
 * and revoke. Never stores raw provider tokens; Composio is the token vault.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([ConnectorConnectionOrmEntity]),
    // JwtAuthGuard/JwtStrategy live in UsersModule, mirrored from
    // ContextModule's import for the same reason.
    UsersModule,
  ],
  controllers: [ConnectorsController],
  providers: [
    {
      provide: CONNECTOR_CONNECTION_REPOSITORY,
      useClass: ConnectorConnectionTypeOrmRepository,
    },
    ComposioClientProvider,
    { provide: CONNECTOR_GATEWAY, useClass: ComposioGateway },
    { provide: CONNECTOR_TOOL_GATEWAY, useClass: ComposioToolGateway },
    InitiateConnectionUseCase,
    ListConnectionsUseCase,
    GetConnectionUseCase,
    RevokeConnectionUseCase,
    SyncConnectionStatusUseCase,
  ],
  exports: [
    CONNECTOR_CONNECTION_REPOSITORY,
    CONNECTOR_GATEWAY,
    CONNECTOR_TOOL_GATEWAY,
  ],
})
export class ConnectorsModule {}
