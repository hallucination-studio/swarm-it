import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const target = "http://127.0.0.1:4318";

export default {
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": target,
      "/ws": { target, ws: true },
    },
  },
};
