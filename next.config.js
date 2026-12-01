/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    remotePatterns: [
      "i.scdn.co",
      "mosaic.scdn.co",
      "image-cdn-ak.spotifycdn.com",
      "image-cdn-fa.spotifycdn.com",
      "images-ak.spotifycdn.com",
      "images-fa.spotifycdn.com",
    ].map((hostname) => ({ protocol: "https", hostname, pathname: "/**" })),
  },
  async headers() {
    const revision = process.env.VERCEL_GIT_COMMIT_SHA;
    const deployment = process.env.VERCEL_URL;
    if (process.env.VERCEL_ENV === "production" && !/^[a-f0-9]{40}$/.test(revision ?? "")) {
      throw new Error("Missing production Git revision");
    }
    if (process.env.VERCEL_ENV === "production" && !deployment) {
      throw new Error("Missing production deployment hostname");
    }
    return [
      ...(revision && /^[a-f0-9]{40}$/.test(revision)
        ? [{ source: "/auth/login", headers: [{ key: "X-App-Revision", value: revision }] }]
        : []),
      {
        source: "/:path*",
        headers: [
          ...(deployment ? [{ key: "X-App-Deployment", value: deployment }] : []),
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
