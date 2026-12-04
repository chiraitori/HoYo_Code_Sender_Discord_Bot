'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const authMiddleware = require('../security/authMiddleware');
const { createEdgeSecretMiddleware } = require('../security/dashboardBridge');
const {
    parseTrustProxy,
    createCorsOptions,
    securityHeadersMiddleware,
    createPublicLimiter,
    createDashboardApiLimiter,
    createServerActionLimiter,
    jsonBodyErrorHandler,
    logDashboardAudit
} = require('../security/httpSecurity');
const { ClusterTopologyService } = require('./ClusterTopologyService');

/**
 * Express HTTP & REST API controller coordinating public feeds and signed dashboard endpoints.
 */
class BotHttpServer {
    constructor({
        client,
        codeFeedService,
        topologyService,
        guildConfigService,
        getHealthSnapshot = () => null,
        setupTopgg = null,
        port = process.env.PORT || 3000,
        bindHost = process.env.API_BIND_HOST || '0.0.0.0',
        publicDir = path.join(__dirname, '..', '..', 'public')
    }) {
        this.client = client;
        this.codeFeedService = codeFeedService;
        this.topologyService = topologyService;
        this.guildConfigService = guildConfigService;
        this.getHealthSnapshot = getHealthSnapshot;
        this.setupTopgg = setupTopgg;
        this.port = port;
        this.bindHost = bindHost;
        this.publicDir = publicDir;
        this.httpServer = null;

        this.publicLimiter = createPublicLimiter();
        this.dashboardApiLimiter = createDashboardApiLimiter();
        this.testNotificationLimiter = createServerActionLimiter({
            windowMs: 5 * 60 * 1000,
            max: 5,
            message: 'Too many test notifications for this server. Please wait 5 minutes.'
        });
        this.resetConfigLimiter = createServerActionLimiter({
            windowMs: 15 * 60 * 1000,
            max: 3,
            message: 'Too many configuration reset requests for this server. Please wait 15 minutes.'
        });
        this.edgeSecretMiddleware = createEdgeSecretMiddleware();

        this.app = this.buildApp();
    }

    buildApp() {
        const app = express();
        app.disable('x-powered-by');
        app.set('trust proxy', parseTrustProxy());

        app.use(securityHeadersMiddleware);
        app.use(cors(createCorsOptions()));
        app.use(express.json({
            limit: '64kb',
            verify: (req, _res, buf) => {
                req.rawBody = buf;
            }
        }));
        app.use(jsonBodyErrorHandler);
        app.use(express.static(this.publicDir));

        this.registerHealthRoute(app);

        app.use('/api', this.edgeSecretMiddleware);
        app.use('/api/codes', this.publicLimiter);
        app.use('/api/livestreams', this.publicLimiter);
        app.use('/api/bot', authMiddleware, this.dashboardApiLimiter);
        app.use('/api/server', authMiddleware, this.dashboardApiLimiter);

        this.registerPublicFeedRoutes(app);
        this.registerBotTelemetryRoutes(app);
        this.registerServerAdminRoutes(app);

        app.get('/', (req, res) => {
            res.sendFile(path.join(this.publicDir, 'index.html'));
        });

        if (typeof this.setupTopgg === 'function') {
            this.setupTopgg(app, this.client);
        }

        app.use((err, req, res, _next) => {
            console.error('[HTTP] Unhandled Express error:', err);
            if (res.headersSent) {
                return;
            }
            res.status(err?.status || 500).json({
                error: 'Internal Server Error',
                requestId: req.requestId || null
            });
        });

        return app;
    }

    registerHealthRoute(app) {
        app.get('/health', this.publicLimiter, (req, res) => {
            const snapshot = this.getHealthSnapshot();
            if (!snapshot) {
                return res.status(503).json({
                    status: 'starting',
                    healthy: false,
                    version: process.env.VERSION || require('../../package.json').version
                });
            }

            return res.status(snapshot.healthy ? 200 : 503).json({
                ...snapshot,
                version: process.env.VERSION || require('../../package.json').version
            });
        });
    }

    registerPublicFeedRoutes(app) {
        app.get('/api/codes', async (req, res) => {
            try {
                const { payload, etag } = await this.codeFeedService.getUnifiedCodesPayload();
                res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
                res.setHeader('ETag', etag);

                if (req.headers['if-none-match'] === etag) {
                    return res.status(304).end();
                }
                return res.json(payload);
            } catch (error) {
                console.error('Error fetching unified codes:', error);
                return res.status(500).json({ error: 'Failed to fetch codes' });
            }
        });

        for (const profile of this.codeFeedService.gameCatalog.list()) {
            app.get(`/api/codes/${profile.shortKey}`, async (req, res) => {
                try {
                    const data = await this.codeFeedService.getGameCodes(profile.dbKey);
                    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
                    res.json(data);
                } catch (error) {
                    console.error(`Error fetching ${profile.name} codes:`, error);
                    res.status(500).json({ error: 'Failed to fetch codes' });
                }
            });
        }

        app.get('/api/livestreams', async (req, res) => {
            try {
                const payload = await this.codeFeedService.getLivestreamsStatus();
                res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
                return res.json(payload);
            } catch (error) {
                console.error('Error fetching livestream status:', error);
                return res.status(500).json({ error: 'Failed to fetch livestream status' });
            }
        });
    }

    registerBotTelemetryRoutes(app) {
        app.get('/api/bot/ping', (req, res) => {
            res.json({
                ok: true,
                botReady: Boolean(this.client && this.client.isReady()),
                shardCount: this.client?.shard ? this.client.shard.count : 1,
                authMode: req.dashboardAuth?.mode || 'unknown',
                serverTime: Date.now(),
                requestId: req.requestId || null
            });
        });

        app.get('/api/bot/stats', async (req, res) => {
            try {
                if (!this.client || !this.client.isReady()) {
                    return res.status(503).json({ error: 'Bot is not ready' });
                }
                const stats = await this.topologyService.buildAggregatedBotStats();
                res.json(stats);
            } catch (error) {
                console.error('Error fetching bot stats:', error);
                res.status(500).json({ error: 'Failed to fetch bot stats' });
            }
        });

        app.get('/api/bot/guilds', async (req, res) => {
            try {
                if (!this.client || !this.client.isReady()) {
                    return res.status(503).json({ error: 'Bot is not ready' });
                }
                const guilds = await this.topologyService.getClusterGuilds();
                res.json({ guilds, total: guilds.length });
            } catch (error) {
                console.error('Error fetching guild info:', error);
                res.status(500).json({ error: 'Failed to fetch guild info' });
            }
        });

        app.get('/api/bot/commands', async (req, res) => {
            try {
                const commands = this.client.commands.map(command => ({
                    name: command.data.name,
                    description: command.data.description,
                    options: command.data.options || []
                }));
                res.json({ commands, total: commands.length });
            } catch (error) {
                console.error('Error fetching commands:', error);
                res.status(500).json({ error: 'Failed to fetch commands' });
            }
        });

        app.get('/api/bot/guild/:guildId', async (req, res) => {
            try {
                const guildId = ClusterTopologyService.validateGuildId(req.params.guildId);
                if (!guildId) {
                    return res.status(400).json({ error: 'Invalid guild ID format' });
                }
                if (!this.client || !this.client.isReady()) {
                    return res.status(503).json({ error: 'Bot is not ready' });
                }

                const guildInfo = await this.topologyService.getGuildAcrossShards(guildId);
                if (!guildInfo) {
                    return res.status(404).json({ error: 'Guild not found' });
                }
                res.json(guildInfo);
            } catch (error) {
                console.error('Error fetching guild info:', error);
                res.status(500).json({ error: 'Failed to fetch guild info' });
            }
        });
    }

    handleServerRoute(errorLabel, handler) {
        return async (req, res) => {
            try {
                const serverId = ClusterTopologyService.validateGuildId(req.params.serverId);
                if (!serverId) {
                    return res.status(400).json({ error: 'Invalid server ID format' });
                }
                const result = await handler(serverId, req);
                if (result.audit) {
                    logDashboardAudit(req, result.audit.action, result.audit.details);
                }
                return res.status(result.status).json(result.payload);
            } catch (error) {
                console.error(`Error ${errorLabel}:`, error);
                return res.status(500).json({ error: `Failed to ${errorLabel}` });
            }
        };
    }

    registerServerAdminRoutes(app) {
        const svc = this.guildConfigService;

        app.get('/api/server/:serverId/snapshot', this.handleServerRoute('fetch server snapshot', id => svc.getSnapshot(id)));
        app.put('/api/server/:serverId/snapshot', this.handleServerRoute('update server snapshot', (id, req) => svc.updateSnapshot(id, req.body)));

        app.get('/api/server/:serverId/config', this.handleServerRoute('fetch server config', id => svc.getConfig(id)));
        app.put('/api/server/:serverId/config', this.handleServerRoute('update server config', (id, req) => svc.updateConfig(id, req.body)));

        app.get('/api/server/:serverId/language', this.handleServerRoute('fetch server language', id => svc.getLanguage(id)));
        app.put('/api/server/:serverId/language', this.handleServerRoute('update server language', (id, req) => svc.updateLanguage(id, req.body)));

        app.get('/api/server/:serverId/settings', this.handleServerRoute('fetch server settings', id => svc.getSettings(id)));
        app.put('/api/server/:serverId/settings', this.handleServerRoute('update server settings', (id, req) => svc.updateSettings(id, req.body)));

        app.post(
            '/api/server/:serverId/test',
            this.testNotificationLimiter,
            this.handleServerRoute('send test notification', (id, req) => svc.sendTestNotification(id, req.body))
        );
        app.post(
            '/api/server/:serverId/check-channels',
            this.handleServerRoute('check channel permissions', id => svc.checkChannels(id))
        );
        app.post(
            '/api/server/:serverId/post-code',
            this.testNotificationLimiter,
            this.handleServerRoute('post codes to Discord', (id, req) => svc.postManualCodes(id, req.body))
        );
        app.post(
            '/api/server/:serverId/reset',
            this.resetConfigLimiter,
            this.handleServerRoute('reset configuration', id => svc.resetServer(id))
        );
    }

    listen() {
        if (!process.env.AUTH_BOT_SECRET || process.env.AUTH_BOT_SECRET.trim().length < 32) {
            console.warn('⚠️  AUTH_BOT_SECRET should be at least 32 random characters for secure Vercel <-> VPS communication.');
        }

        this.httpServer = this.app.listen(this.port, this.bindHost, () => {
            console.log(`Web server running on ${this.bindHost}:${this.port}`);
        });
        this.httpServer.keepAliveTimeout = 65_000;
        this.httpServer.headersTimeout = 66_000;
        this.httpServer.requestTimeout = 30_000;
        return this.httpServer;
    }

    async close() {
        if (!this.httpServer) return;
        this.httpServer.closeIdleConnections?.();
        await new Promise(resolve => this.httpServer.close(resolve));
        this.httpServer = null;
    }
}

module.exports = {
    BotHttpServer
};
