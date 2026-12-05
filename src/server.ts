import { buildApp } from "./api/app.js";

const port = Number(process.env.PORT ?? 8090);
const { app } = buildApp();

app.listen(port, () => {
  console.log(`den-engagement-analytics listening on port ${port}`);
});
