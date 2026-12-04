// ESLint finds likely bugs. Run: npm run lint
// It fails on warnings too (--max-warnings=0), so CI catches everything.

const globals = require("globals");

module.exports = [
  {
    ignores: ["node_modules/", "coverage/", "prisma/migrations/"],
  },

  {
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      // Prefix with _ to keep something unused on purpose, e.g.
      // `const { password: _, ...user } = row` (drops the password).
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-undef": "error",
      // No console.log debugging left in the code. error/warn/info are
      // allowed for real server logs (e.g. the error handler, startup).
      "no-console": ["error", { allow: ["error", "warn", "info"] }],
    },
  },

  // Tests silence console output on purpose (console.error = () => {}).
  {
    files: ["test/**/*.js"],
    rules: {
      "no-console": "off",
    },
  },
];
