const globals = require("globals");

module.exports = [
    {
        // Vendored design-taste skill bundle (assets/scripts) is not project code.
        ignores: [".agent/skills/**"]
    },
    {
        files: ["**/*.js"],

        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "commonjs",

            globals: {
                ...globals.node
            }
        },

        rules: {
            "no-unused-vars": "error",
            "no-undef": "error"
        }
    },
    {
        // Browser frontend scripts in public/
        files: ["public/**/*.js"],

        languageOptions: {
            sourceType: "module",
            globals: {
                ...globals.browser
            }
        }
    }
];