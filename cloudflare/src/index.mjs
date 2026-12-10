function jsonError(status, message) {
    return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
    });
}

export default {
    async fetch(request, env) {
        if (!env.ORIGIN_URL) {
            return jsonError(503, "Worker origin is not configured.");
        }

        let origin;
        try {
            origin = new URL(env.ORIGIN_URL);
        } catch {
            return jsonError(500, "Worker origin must be a valid HTTPS URL.");
        }

        if (
            origin.protocol !== "https:" ||
            origin.pathname !== "/" ||
            origin.search ||
            origin.hash ||
            origin.username ||
            origin.password
        ) {
            return jsonError(500, "Worker origin must be a valid HTTPS origin without a path.");
        }

        const upstreamUrl = new URL(request.url);
        upstreamUrl.protocol = origin.protocol;
        upstreamUrl.host = origin.host;

        return fetch(new Request(upstreamUrl, request));
    },
};
