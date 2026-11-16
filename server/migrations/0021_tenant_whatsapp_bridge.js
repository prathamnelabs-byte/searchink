/**
 * Per-workspace WhatsApp bridge.
 *
 * One bridge process can be logged into exactly one phone. A single
 * WHATSAPP_BRIDGE_URL therefore means one person's WhatsApp, shared by every
 * account on the server — which is the opposite of what a per-user product
 * needs.
 *
 * Each workspace stores its own bridge URL here. Resolution order is
 * workspace setting -> environment default, so a single-user install keeps
 * working with one env var, while a shared server gives every account its own.
 */
export const up = (pgm) => {
  pgm.addColumns('tenants', {
    whatsapp_bridge_url: { type: 'text' },
  });
};

export const down = (pgm) => {
  pgm.dropColumns('tenants', ['whatsapp_bridge_url']);
};
