import { httpServerHandler } from "cloudflare:node";
import app from "../erp-backend-src/app.js";
app.listen(3000);

export default httpServerHandler({ port: 3000 });