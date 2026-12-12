import type { DetailedHTMLProps, HTMLAttributes } from "react";

/** Lets a React app write `<install-guide name="…" icon="…" />` with typed props. Import once: `import type {} from "@spaces-kit/install-guide/react"`. */
type InstallGuideProps = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
  name?: string;
  "long-name"?: string;
  icon?: string;
  host?: string;
  platform?: "auto" | "ios" | "android";
  version?: number | string;
  lang?: string;
  theme?: "auto" | "light" | "dark";
  motion?: "auto" | "full" | "light" | "none";
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "install-guide": InstallGuideProps;
    }
  }
}
