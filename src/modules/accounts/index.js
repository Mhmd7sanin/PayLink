const { createAccountsRouter, requireAuth } = require("./routes");
const { writeAudit } = require("./audit");
const { withTransaction } = require("./transaction");
const authService = require("./auth/auth.service");
const usersService = require("./users/users.service");
const walletsService = require("./wallets/wallets.service");
const passwordModule = require("./auth/password");
const tokenModule = require("./auth/token");
const { HttpError } = require("./errors");

// Public module surface: other modules import from here
// (e.g. payments will use holdFunds/captureHold/releaseHold).
module.exports = {
    createAccountsRouter,
    requireAuth,
    writeAudit,
    withTransaction,
    HttpError,
    ...passwordModule,
    ...tokenModule,
    ...authService,
    ...usersService,
    ...walletsService
};
