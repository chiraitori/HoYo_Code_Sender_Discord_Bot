'use strict';

const LivestreamTracking = require('../../models/LivestreamTracking');
const Code = require('../../models/Code');
const hoyolabApi = require('../games/hoyolabAPI');
const distributor = require('./livestreamDistribution');
const announcementService = require('./livestreamAnnouncement');
const { LivestreamCheckerService } = require('./LivestreamCheckerService');

const defaultLivestreamChecker = new LivestreamCheckerService({
    TrackingModel: LivestreamTracking,
    CodeModel: Code,
    hoyolabApi,
    distributor,
    announcementService
});

module.exports = {
    LivestreamCheckerService,
    defaultLivestreamChecker,
    startLivestreamChecker: (client) => defaultLivestreamChecker.start(client),
    stopLivestreamChecker: () => defaultLivestreamChecker.stop(),
    checkAllGames: (client) => defaultLivestreamChecker.checkAllGames(client),
    checkGame: (client, game) => defaultLivestreamChecker.checkGame(client, game)
};
