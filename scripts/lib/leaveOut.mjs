// Grammars and themes that shiki brings under the GPL. This extension is MIT, so they must not be part of the package.
export const GRAMMARS = ['ada', 'gnuplot', 'nginx', 'racket'];
export const THEMES = ['aurora-x'];

/** esbuild plugin: replaces these files with empty ones. src/ui/highlight.ts shows such files without colors. */
export const leaveOutGpl = {
  name: 'leave-out-gpl',
  setup(build) {
    build.onLoad({ filter: /@shikijs[\\/](langs|themes)[\\/]dist[\\/][\w-]+\.mjs$/ }, ({ path }) => {
      const [, kind, name] = /(langs|themes)[\\/]dist[\\/]([\w-]+)\.mjs$/.exec(path);
      return (kind === 'langs' ? GRAMMARS : THEMES).includes(name) ? { contents: 'export default [];' } : undefined;
    });
  },
};
