import js from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "dashboard/app/**", "dashboard/.next/**", "dashboard/node_modules/**", "dashboard/middleware.ts", "dashboard/lib/supabase/**", "dashboard/next.config.mjs", "dashboard/next-env.d.ts"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier
);
