# Cloudflare Workers deployment

This Worker proxies requests to the existing Node.js application. The Express
app uses MySQL and Node.js services, so it remains hosted on a Node-compatible
platform (for example, the service configured in `render.yaml`); the Worker is
the Cloudflare edge entry point, not a replacement runtime for the app.

## Deploy

1. Deploy the application to a Node.js host and confirm its public URL works
   over HTTPS.
2. From this directory, authenticate with Wrangler:

   ```sh
   npx wrangler login
   ```

3. Configure the upstream origin as a Worker secret. Use only the origin,
   without a path or trailing route:

   ```sh
   npx wrangler secret put ORIGIN_URL
   ```

   For example: `https://your-app.example.com`
4. Deploy the Worker:

   ```sh
   npx wrangler deploy
   ```

Wrangler prints the Worker URL. To use a custom domain, configure it in the
Cloudflare dashboard under the Worker’s **Domains & Routes** settings.

The Worker returns a clear error if `ORIGIN_URL` is missing or invalid. It
forwards request paths, query strings, methods, headers, and bodies to the
configured HTTPS origin.
