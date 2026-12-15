const config = require("../../../config");
const { createAquacoAdapter } = require("./adapter");
const { BillerError, ERROR_CODES } = require("./errors");

// AquaCo identifier in the Catalog seed / shared contract: biller_code.
const AQUACO_CODE = "AQUACO";

// Default instance from central config (src/config.js `aquaco` section);
// tests construct isolated adapters via createAquacoAdapter instead.
function defaultAquacoAdapter() {
    return createAquacoAdapter({
        baseUrl: config.aquaco.baseUrl,
        timeoutMs: config.aquaco.timeoutMs
    });
}

const aquacoAdapter = defaultAquacoAdapter();

// Public module surface for AquaCo. The shared Factory is NOT created here
// (no getAdapter in this branch). Proposed registration for the Lead's
// integration/merge PR, once the factory file exists:
//   const aquaco = require("./aquaco");
//   adapters[aquaco.AQUACO_CODE] = aquaco.aquacoAdapter;
//   // getAdapter(billerCode): exact/AQUACO code lookup, unknown code throws.
module.exports = {
    AQUACO_CODE,
    createAquacoAdapter,
    aquacoAdapter,
    BillerError,
    ERROR_CODES
};
