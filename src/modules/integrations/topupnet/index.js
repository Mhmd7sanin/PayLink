const { createTopUpNetAdapter, TopUpNetAdapterError } = require("./adapter");

// Public TopUpNet integration surface. Other modules import from here
// only; biller protocol details stay inside this folder.
module.exports = { createTopUpNetAdapter, TopUpNetAdapterError };
