'use strict';

const { Client, Collection, REST, Routes, ActivityType, MessageFlags } = require('discord.js');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { checkAndSendNewCodes } = require('../delivery/autoCodeSend');
const { checkAndSendYearChangeMessage } = require('../guild/yearChangeCheck');
const { setupTopggWebhook } = require('../security/topggWebhook');
const { auditGuildConfigurations } = require('../guild/configAudit');
const { recoverMissingGuildConfigurations } = require('../guild/configRecovery');
const { sendWelcomeMessage } = require('../guild/welcome');
const { startLivestreamChecker, stopLivestreamChecker } = require('../livestream/livestreamChecker');
const { startPostTracker, stopPostTracker } = require('../games/hoyolabPostTracker');
const { getShardIdsFromEnv } = require('./shards');
const { getDiscordIdentityError } = require('../discord/discordIdentity');
const { reconcileAllConfiguredRoles } = require('../guild/configuredRoles');
const { createDiscordClientOptions } = require('../discord/discordClientOptions');
const { createSelfMaintenance, shouldRunConfigRecovery } = require('./selfMaintenance');
const { CodeFeedService } = require('./CodeFeedService');
const { ClusterTopologyService } = require('./ClusterTopologyService');
const { GuildConfigurationService } = require('./GuildConfigurationService');
const { BotHttpServer } = require('./BotHttpServer');

/**
 * Coordinates Discord gateway, MongoDB connection, slash command routing, HTTP server, and background jobs.
 */
class DiscordBotRuntime {
    constructor({
        env = process.env,
        commandsDir = path.join(__dirname, '..', '..', 'commands'),
        modalResolvers = [],
        mongo = mongoose
    } = {}) {
        this.env = env;
        this.commandsDir = commandsDir;
        this.modalResolvers = modalResolvers;
        this.mongo = mongo;

        this.shardIds = getShardIdsFromEnv();
        this.runsPrimaryServices = this.shardIds.includes(0);

        this.client = new Client(createDiscordClientOptions());
        this.client.commands = new Collection();

        this.codeFeedService = new CodeFeedService();
        this.topologyService = new ClusterTopologyService({ client: this.client });
        this.guildConfigService = new GuildConfigurationService({
            client: this.client,
            topologyService: this.topologyService,
            codeFeedService: this.codeFeedService
        });

        this.selfMaintenance = null;
        this.presenceInterval = null;
        this.codeCheckInterval = null;
        this.yearCheckInterval = null;
        this.shuttingDown = false;
        this.registeredCommandPayload = [];

        this.httpServer = new BotHttpServer({
            client: this.client,
            codeFeedService: this.codeFeedService,
            topologyService: this.topologyService,
            guildConfigService: this.guildConfigService,
            getHealthSnapshot: () => this.selfMaintenance?.getSnapshot() || null,
            setupTopgg: this.runsPrimaryServices ? setupTopggWebhook : null
        });
    }

    validateEnvironment() {
        const requiredEnvVars = ['DISCORD_TOKEN', 'CLIENT_ID', 'MONGODB_URI'];
        const missingEnvVars = requiredEnvVars.filter(varName => !this.env[varName]);
        if (missingEnvVars.length > 0) {
            console.error('❌ Missing required environment variables:', missingEnvVars.join(', '));
            console.error('Please check your .env file and ensure all required variables are set.');
            process.exit(1);
        }

        const optionalEnvVars = {
            WEBHOOK_PASSWORD: 'Top.gg webhook functionality will be disabled',
            TOPGG_TOKEN: 'Vote checking functionality will be limited',
            VERSION: 'Version display will show as undefined'
        };
        for (const [varName, warning] of Object.entries(optionalEnvVars)) {
            if (!this.env[varName]) {
                console.warn(`⚠️  Optional environment variable missing: ${varName} - ${warning}`);
            }
        }
        console.log('✅ Environment validation completed');
    }

    loadCommands() {
        const commands = [];
        const commandFiles = fs.readdirSync(this.commandsDir).filter(file => file.endsWith('.js'));

        for (const file of commandFiles) {
            const filePath = path.join(this.commandsDir, file);
            delete require.cache[require.resolve(filePath)];
            const command = require(filePath);

            if ('data' in command && 'execute' in command) {
                commands.push(command.data.toJSON());
                this.client.commands.set(command.data.name, command);
            }
        }

        this.registeredCommandPayload = commands;
        console.log(`Loaded ${commands.length} command handler(s)`);
        return commands;
    }

    async registerCommands() {
        try {
            const rest = new REST({ version: '10' }).setToken(this.env.DISCORD_TOKEN);
            console.log('Started refreshing application (/) commands.');
            await rest.put(
                Routes.applicationCommands(this.env.CLIENT_ID),
                { body: this.registeredCommandPayload }
            );
            console.log('Successfully registered application commands.');
            return true;
        } catch (error) {
            console.error('Error registering commands:', error);
            return false;
        }
    }

    async replyInteractionError(interaction, message) {
        const payload = { content: message, flags: MessageFlags.Ephemeral };
        try {
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply(payload);
            } else {
                await interaction.reply(payload);
            }
        } catch (responseError) {
            if (responseError?.code !== 40060 && responseError?.code !== 10062) {
                throw responseError;
            }
        }
    }

    async handleInteraction(interaction) {
        try {
            if (interaction.isChatInputCommand()) {
                const command = this.client.commands.get(interaction.commandName);
                if (!command) return;

                try {
                    await command.execute(interaction);
                } catch (error) {
                    console.error('Command execution error:', error);
                    await this.replyInteractionError(interaction, 'An error occurred while executing this command.');
                }
            }

            if (interaction.isModalSubmit()) {
                const resolver = this.modalResolvers.find(entry => entry.matches(interaction));
                const command = resolver?.resolveCommand(this.client) || null;
                if (command?.modalSubmit) {
                    try {
                        await command.modalSubmit(interaction);
                    } catch (error) {
                        console.error('Modal submission error:', error);
                        await this.replyInteractionError(
                            interaction,
                            'An error occurred while processing this submission.'
                        );
                    }
                }
            }
        } catch (error) {
            console.error('Interaction error:', error);
        }
    }

    updatePresence() {
        if (!this.client.isReady() || !this.client.user) {
            return;
        }
        try {
            this.client.user.setPresence({
                activities: [{
                    name: `for redemption codes | ${this.env.VERSION || require('../../package.json').version}`,
                    type: ActivityType.Watching
                }],
                status: 'online'
            });
        } catch (error) {
            console.warn('[Presence] Failed to update presence:', error.message);
        }
    }

    async runPrimaryStartupTasks() {
        let configAudit;
        try {
            configAudit = await auditGuildConfigurations(this.client);
        } catch (error) {
            console.error('[Config Audit] Startup audit failed:', error.message);
        }

        if (shouldRunConfigRecovery(configAudit)) {
            try {
                const recovery = await recoverMissingGuildConfigurations(
                    this.client,
                    configAudit.missingConfigGuildIds
                );
                if (recovery.recovered > 0) {
                    configAudit = await auditGuildConfigurations(this.client);
                }
            } catch (error) {
                console.error('[Config Recovery] Startup recovery failed:', error);
            }
        }

        try {
            const roleMigration = await reconcileAllConfiguredRoles(this.client);
            console.log(`[Role Config] Startup reconciliation complete: ${JSON.stringify(roleMigration)}`);
        } catch (error) {
            console.error('[Role Config] Startup reconciliation failed:', error);
        }

        this.codeCheckInterval = setInterval(() => {
            checkAndSendNewCodes(this.client).catch(error => {
                console.error('Scheduled code check failed:', error);
            });
        }, 5 * 60 * 1000);
        checkAndSendNewCodes(this.client).catch(error => {
            console.error('Initial code check failed:', error);
        });

        this.yearCheckInterval = setInterval(() => {
            checkAndSendYearChangeMessage(this.client).catch(error => {
                console.error('Scheduled year change check failed:', error);
            });
        }, 30 * 60 * 1000);
        checkAndSendYearChangeMessage(this.client).catch(error => {
            console.error('Initial year change check failed:', error);
        });

        if (this.env.LIVESTREAM_TRACKING_ENABLED !== 'false') {
            try {
                await startPostTracker(this.client);
            } catch (error) {
                console.error('[Post Tracker] Startup failed:', error);
            }
            startLivestreamChecker(this.client);
        } else {
            console.log('[Livestream] Tracking disabled by LIVESTREAM_TRACKING_ENABLED=false');
        }
    }

    attachDiscordEvents() {
        this.client.once('clientReady', async () => {
            const wsShardIds = Array.from(this.client.ws.shards.keys());
            console.log(
                `Logged in as ${this.client.user.tag} | WS Shards: [${wsShardIds.join(', ')}] | Primary: ${this.runsPrimaryServices}`
            );
            const identityError = getDiscordIdentityError(this.client.user, this.env.CLIENT_ID);
            if (identityError) {
                console.error(`[Startup] ${identityError}`);
                console.error('[Startup] Use DISCORD_TOKEN and CLIENT_ID from the same Discord application.');
                await this.shutdown('CONFIG_ERROR', 1);
                return;
            }

            this.selfMaintenance = createSelfMaintenance({
                client: this.client,
                shardIds: wsShardIds,
                getMongoReadyState: () => this.mongo.connection.readyState,
                onUnhealthy: () => this.shutdown('SELF_MAINTENANCE', 1)
            });

            if (this.runsPrimaryServices) {
                try {
                    const registered = await this.registerCommands();
                    if (registered) {
                        console.log('Commands registered successfully');
                    }
                } catch (error) {
                    console.error('Error during startup:', error);
                }
            }

            this.updatePresence();
            this.presenceInterval = setInterval(() => this.updatePresence(), 30 * 60 * 1000);
            this.presenceInterval.unref?.();

            if (this.runsPrimaryServices) {
                await this.runPrimaryStartupTasks();
            } else {
                console.log(`[Shard ${wsShardIds.join(',')}] Running as worker (no singleton services)`);
            }
        });

        this.client.on('guildCreate', async (guild) => {
            console.log(`Joined new guild: ${guild.name} (${guild.id})`);
            await sendWelcomeMessage(guild, this.client);
        });

        this.client.on('guildDelete', async (guild) => {
            console.log(`Removed from guild: ${guild.name} (${guild.id})`);
        });

        this.client.on('interactionCreate', interaction => void this.handleInteraction(interaction));
    }

    attachProcessSignals() {
        process.on('uncaughtException', error => {
            console.error('Uncaught Exception:', error);
            void this.shutdown('UNCAUGHT_EXCEPTION', 1);
        });

        process.on('unhandledRejection', error => {
            console.error('Unhandled Rejection:', error);
            void this.shutdown('UNHANDLED_REJECTION', 1);
        });

        process.once('SIGTERM', () => void this.shutdown('SIGTERM'));
        process.once('SIGINT', () => void this.shutdown('SIGINT'));
    }

    async connectServices() {
        try {
            await this.mongo.connect(this.env.MONGODB_URI, {
                compressors: ['zlib'],
                maxPoolSize: this.runsPrimaryServices ? 10 : 3
            });
            console.log('Connected to MongoDB');
            await this.client.login(this.env.DISCORD_TOKEN);
        } catch (error) {
            console.error('[Startup] MongoDB or Discord connection failed:', error);
            await this.shutdown('STARTUP_CONNECTION_ERROR', 1);
        }
    }

    async start() {
        this.validateEnvironment();
        this.loadCommands();

        if (this.runsPrimaryServices) {
            this.httpServer.listen();
            this.codeFeedService.startCleanup();
        }

        this.attachDiscordEvents();
        this.attachProcessSignals();
        await this.connectServices();
    }

    async shutdown(signal, exitCode = 0) {
        if (this.shuttingDown) {
            return;
        }
        this.shuttingDown = true;
        console.log(`Received ${signal}; shutting down bot...`);

        const forceExitTimer = setTimeout(() => process.exit(exitCode), 10_000);
        forceExitTimer.unref();

        this.selfMaintenance?.stop();
        this.codeFeedService.stopCleanup();
        if (this.presenceInterval) clearInterval(this.presenceInterval);
        if (this.codeCheckInterval) clearInterval(this.codeCheckInterval);
        if (this.yearCheckInterval) clearInterval(this.yearCheckInterval);
        stopLivestreamChecker();
        stopPostTracker();

        await this.httpServer.close();
        this.client.destroy();
        await this.mongo.disconnect().catch(() => {});
        clearTimeout(forceExitTimer);
        process.exit(exitCode);
    }
}

module.exports = {
    DiscordBotRuntime
};
