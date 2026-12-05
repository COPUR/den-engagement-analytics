export default {
  paths: ["tests/features/den/**/*.feature"],
  import: [
    "tests/acceptance/support/world.ts",
    "tests/acceptance/steps/common.steps.ts",
    "tests/acceptance/steps/den.steps.ts",
  ],
  format: [
    "progress",
    "json:reports/cucumber.json",
    "junit:reports/junit.xml",
  ],
};
