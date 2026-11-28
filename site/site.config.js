(function (root) {
  const SITE_CONFIG = {
    // Replace placeholder contact details before deploying to Cloudflare Pages or GitHub Pages.
    engineerName: "Frans",
    brandLine: "Frans · Automation Infra",
    roleTitle: "Independent Systems & Automation Engineer",
    email: "frans@rztech.web.id",
    apiAuditEndpoint: "/api/audit",
    bookingUrl: "",
    githubUrl: "https://github.com/samesaja",
    redditHandle: "",
    foundingClientSlotsOpen: 2,
    pricing: {
      starter: {
        name: "Starter Migration",
        regularUsd: 290,
        foundingUsd: 175,
        zapLimit: 5,
        warrantyDays: 14,
      },
      fullOps: {
        name: "Full Ops Migration",
        regularUsd: 690,
        foundingUsd: 420,
        zapLimit: 15,
        warrantyDays: 30,
      },
      retainer: {
        name: "Quiet Ops Retainer",
        monthlyUsd: 129,
      },
    },
    paymentRails: [
      "Wise (USD / EUR / GBP)",
      "Bitwage",
      "PayPal",
      "Crypto (USDC / USDT)",
    ],
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = SITE_CONFIG;
  }
  if (root && typeof root === "object") {
    root.SITE_CONFIG = SITE_CONFIG;
  }
})(typeof window !== "undefined" ? window : globalThis);
