const express = require("express");
const authService = require("./auth/auth.service");
const usersService = require("./users/users.service");
const walletsService = require("./wallets/wallets.service");
const { verifyToken } = require("./auth/token");
const { HttpError } = require("./errors");

// Builds auth middleware: requires a valid Bearer token, optionally
// restricted to roles, and an account that is still usable - a block
// applies to the very next request, not at token expiry.
function requireAuth(...allowedRoles) {
    return async (req, res, next) => {
        const header = req.get("authorization") || "";
        const [scheme, token] = header.split(" ");

        if (scheme !== "Bearer" || !token) {
            return next(new HttpError(401, "UNAUTHORIZED", "Missing bearer token"));
        }

        let payload;
        try {
            payload = verifyToken(token);
        } catch (error) {
            return next(error);
        }

        if (allowedRoles.length > 0 && !allowedRoles.includes(payload.role)) {
            return next(new HttpError(403, "FORBIDDEN", "This role cannot perform this operation"));
        }

        try {
            await usersService.assertAccountActive(payload.sub);
        } catch (error) {
            return next(error);
        }

        req.auth = { accountId: payload.sub, role: payload.role };
        return next();
    };
}

// Wraps an async handler so rejected promises reach the error middleware.
function route(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res);
        } catch (error) {
            next(error);
        }
    };
}

// Builds the accounts/wallet router (auth, account, wallet, admin-wallet routes).
function createAccountsRouter() {
    const router = express.Router();

    // POST /auth/register — creates an account and returns a token.
    router.post(
        "/auth/register",
        route(async (req, res) => {
            const result = await authService.registerUser(req.body || {});
            res.status(201).json(result);
        })
    );

    // POST /auth/login — authenticates by phone and password.
    router.post(
        "/auth/login",
        route(async (req, res) => {
            const result = await authService.login(req.body || {});
            res.json(result);
        })
    );

    // GET /accounts/me — returns the signed-in account profile.
    router.get(
        "/accounts/me",
        requireAuth(),
        route(async (req, res) => {
            res.json(await usersService.getAccountById(req.auth.accountId));
        })
    );

    // POST /accounts/me/verify — upgrades the signed-in customer to VERIFIED.
    router.post(
        "/accounts/me/verify",
        requireAuth("CUSTOMER"),
        route(async (req, res) => {
            res.json(await usersService.verifyUser(req.auth.accountId));
        })
    );

    // POST /accounts/me/verification-level — the signed-in customer switches
    // between BASIC and VERIFIED (both directions, audited).
    router.post(
        "/accounts/me/verification-level",
        requireAuth("CUSTOMER"),
        route(async (req, res) => {
            res.json(
                await usersService.setCustomerVerificationLevel(
                    req.auth.accountId,
                    req.auth.accountId,
                    req.body?.level
                )
            );
        })
    );

    // POST /accounts/:accountId/block — support/admin blocks an account.
    router.post(
        "/accounts/:accountId/block",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await usersService.blockAccount(req.auth.accountId, req.params.accountId, req.body?.reason));
        })
    );

    // POST /accounts/:accountId/unblock — support/admin unblocks an account.
    router.post(
        "/accounts/:accountId/unblock",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await usersService.unblockAccount(req.auth.accountId, req.params.accountId, req.body?.reason));
        })
    );

    // GET /wallets/me/balance — returns available/held balances (customer/agent only).
    router.get(
        "/wallets/me/balance",
        requireAuth("CUSTOMER", "AGENT"),
        route(async (req, res) => {
            res.json(await walletsService.getBalances(req.auth.accountId));
        })
    );

    // GET /wallets/me/transactions — returns paginated ledger history (customer/agent only).
    router.get(
        "/wallets/me/transactions",
        requireAuth("CUSTOMER", "AGENT"),
        route(async (req, res) => {
            res.json(await walletsService.listTransactions(req.auth.accountId, req.query));
        })
    );

    // POST /wallets/me/topups — tops up the caller's wallet by simulated card.
    router.post(
        "/wallets/me/topups",
        requireAuth("CUSTOMER"),
        route(async (req, res) => {
            const result = await walletsService.topUpMyWallet(req.auth.accountId, req.body || {});
            res.status(201).json(result);
        })
    );

    // POST /wallets/:customerAccountId/topups — agent credits a customer with cash.
    router.post(
        "/wallets/:customerAccountId/topups",
        requireAuth("AGENT"),
        route(async (req, res) => {
            const result = await walletsService.agentTopUpCustomerWallet(
                req.auth.accountId,
                req.params.customerAccountId,
                req.body || {}
            );
            res.status(201).json(result);
        })
    );

    // POST /admin/accounts — staff onboarding (support: customer/agent,
    // admin: also support). Audited; never creates admin accounts.
    router.post(
        "/admin/accounts",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.status(201).json(await authService.createAccountAsStaff(req.auth, req.body || {}));
        })
    );

    // POST /admin/customers/:accountId/verification-level — support/admin
    // switches a customer between BASIC and VERIFIED (audited).
    router.post(
        "/admin/customers/:accountId/verification-level",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(
                await usersService.setCustomerVerificationLevel(
                    req.auth.accountId,
                    req.params.accountId,
                    req.body?.level
                )
            );
        })
    );

    // GET /customers/by-phone/:phone — AGENT only: resolves the customer being
    // paid for from their phone number (agents never type account UUIDs).
    router.get(
        "/customers/by-phone/:phone",
        requireAuth("AGENT"),
        route(async (req, res) => {
            res.json(await usersService.getCustomerByPhone(req.params.phone));
        })
    );

    // GET /admin/customers/:accountId/profile — one account profile (support/admin).
    router.get(
        "/admin/customers/:accountId/profile",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            const account = await usersService.getAccountById(req.params.accountId);
            const wallet = await walletsService.getWalletByAccountId(req.params.accountId).catch(() => null);
            res.json({ ...account, walletId: wallet ? wallet.wallet_id : null });
        })
    );

    // GET /admin/customers — Admin Console account browser (support/admin).
    router.get(
        "/admin/customers",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await usersService.listAccountsForAdmin({ role: req.query.role }));
        })
    );

    // GET /admin/wallets/:accountId/transactions — admin console wallet lookup.
    router.get(
        "/admin/wallets/:accountId/transactions",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            res.json(await walletsService.listTransactions(req.params.accountId, req.query));
        })
    );

    return router;
}

module.exports = { createAccountsRouter, requireAuth };
