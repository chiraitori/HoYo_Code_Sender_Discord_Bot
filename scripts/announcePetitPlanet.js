#!/usr/bin/env node
'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const { REST, Routes } = require('discord.js');
const Config = require('../models/Config');
const Language = require('../models/Language');
const AnnouncementDelivery = require('../models/AnnouncementDelivery');
const {
    AnnouncementBroadcaster,
    DEFAULT_CAMPAIGN_ID,
    DEFAULT_DASHBOARD_URL,
    buildPetitPlanetAnnouncementEmbed
} = require('../utils/delivery/AnnouncementBroadcaster');

function parseArgs(argv) {
    const args = {
        send: false,
        guildId: null,
        campaignId: DEFAULT_CAMPAIGN_ID,
        delayMs: 250,
        dashboardUrl: process.env.DASHBOARD_URL || DEFAULT_DASHBOARD_URL
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--send') {
            args.send = true;
        } else if (arg === '--dry-run') {
            args.send = false;
        } else if (arg === '--guild' && argv[i + 1]) {
            args.guildId = argv[++i].trim();
        } else if (arg === '--campaign' && argv[i + 1]) {
            args.campaignId = argv[++i].trim();
        } else if (arg === '--delay-ms' && argv[i + 1]) {
            args.delayMs = Math.max(0, Number(argv[++i]) || 250);
        } else if (arg === '--dashboard-url' && argv[i + 1]) {
            args.dashboardUrl = argv[++i].trim();
        }
    }
    return args;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const mongoUri = process.env.MONGODB_URI;
    const token = process.env.DISCORD_TOKEN;

    if (!mongoUri) {
        throw new Error('MONGODB_URI is required in .env');
    }
    if (args.send && !token) {
        throw new Error('DISCORD_TOKEN is required in .env when running with --send');
    }

    await mongoose.connect(mongoUri);

    try {
        const [configs, languages] = await Promise.all([
            Config.find({ channel: { $exists: true, $ne: null } })
                .sort({ _id: -1 })
                .select('guildId channel')
                .lean(),
            Language.find({}).select('guildId language').lean()
        ]);

        const languageByGuild = new Map(languages.map(row => [row.guildId, row.language]));
        const targets = AnnouncementBroadcaster.resolveTargets(configs, languageByGuild, {
            guildId: args.guildId
        });

        const rest = token ? new REST({ version: '10' }).setToken(token) : null;
        const broadcaster = new AnnouncementBroadcaster({
            delayMs: args.delayMs,
            sendEmbed: async (channelId, embed) => {
                await rest.post(Routes.channelMessages(channelId), {
                    body: { embeds: [embed.toJSON()] }
                });
            },
            hasDelivered: async (campaignId, guildId) =>
                Boolean(await AnnouncementDelivery.exists({ campaignId, guildId })),
            markDelivered: async (record) => {
                await AnnouncementDelivery.updateOne(
                    { campaignId: record.campaignId, guildId: record.guildId },
                    { $setOnInsert: record },
                    { upsert: true }
                );
            }
        });

        const langCounts = targets.reduce((acc, t) => {
            acc[t.language] = (acc[t.language] || 0) + 1;
            return acc;
        }, {});

        console.log(
            `[Announcement] mode=${args.send ? 'SEND' : 'DRY-RUN'} campaign=${args.campaignId} `
            + `targets=${targets.length} languages=${JSON.stringify(langCounts)}`
        );

        if (!args.send) {
            const sample = buildPetitPlanetAnnouncementEmbed('en', { dashboardUrl: args.dashboardUrl }).toJSON();
            console.log('[Announcement] Sample EN embed:', JSON.stringify({
                title: sample.title,
                description: sample.description,
                fields: sample.fields
            }, null, 2));
        }

        const summary = await broadcaster.broadcast(targets, {
            campaignId: args.campaignId,
            dryRun: !args.send,
            dashboardUrl: args.dashboardUrl
        });

        console.log('[Announcement] Summary:', JSON.stringify(summary, null, 2));
    } finally {
        await mongoose.disconnect();
    }
}

main().catch(error => {
    console.error('[Announcement] Fatal error:', error);
    process.exit(1);
});
