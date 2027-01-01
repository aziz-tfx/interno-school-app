/** @type {import('tailwindcss').Config} */

// Design language: the school's site (internoedu.uz) turned down to a working
// tool — near-black ink, warm paper, one violet accent, lime as a marker used
// sparingly (.tape in index.css), Oswald capitals for titles and figures.
// Colours are set here once; the dark theme re-maps the same utilities in
// src/index.css.
const violet = {
  50: '#f4f0fe', 100: '#e8e0fd', 200: '#d3c4fb', 300: '#b9a2ff', 400: '#8f6cf0',
  500: '#6e42ea', 600: '#5b2be0', 700: '#4a1fc2', 800: '#3a1a96', 900: '#24183f', 950: '#160d2b',
}
// Neutrals: warm like paper at the light end, ink at the dark one
const paper = {
  50: '#faf8f4', 100: '#f3efe8', 200: '#e4ded4', 300: '#cfc8bc', 400: '#736d65',
  500: '#66615a', 600: '#524e48', 700: '#3a3735', 800: '#1c1b22', 900: '#0a090d', 950: '#060509',
}

export default {
  darkMode: 'class',
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Manrope Variable"', 'ui-sans-serif', 'system-ui', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', 'sans-serif'],
        // titles and figures, in capitals (.display)
        display: ['"Oswald Variable"', '"Manrope Variable"', '"Arial Narrow"', 'sans-serif'],
      },
      colors: {
        slate: paper,
        blue: violet,
        violet,
        purple: violet,
        fuchsia: violet,
        indigo: violet,
        primary: violet,
        lime: { 300: '#e2f76f', 400: '#d6f23b', 500: '#c4e022' },
        // the working shades a step darker: readable as text on paper, and under white
        emerald: { 500: '#07805a', 600: '#047857', 700: '#036045' },
        amber: { 600: '#b45309', 700: '#92400e' },
        cyan: { 600: '#0e7490' },
        red: { 500: '#dc2f2f' },
        // Accent surfaces of the public course page
        mint: '#dfeed3',
        sky2: '#d5e6ee',
        lavender: '#e6e6ee',
        periwinkle: '#e8e0fd',
        aqua: '#dcebee',
        ink: '#0a090d',
        slate2: '#524e48',
        cloud: '#f3efe8',
        mist: '#cfc8bc',
        pebble: '#e4ded4',
      },
      boxShadow: {
        sm: '0 1px 2px rgba(10, 9, 13, 0.05)',
        DEFAULT: '0 1px 3px rgba(10, 9, 13, 0.07)',
        md: '0 4px 14px -4px rgba(10, 9, 13, 0.12)',
        lg: '0 12px 32px -10px rgba(10, 9, 13, 0.18)',
        xl: '0 20px 48px -14px rgba(10, 9, 13, 0.24)',
        '2xl': '0 32px 80px -20px rgba(10, 9, 13, 0.34)',
        monday: '0 1px 2px rgba(10, 9, 13, 0.05)',
        'monday-lift': '0 12px 32px -10px rgba(10, 9, 13, 0.18)',
      },
      borderRadius: {
        md: '5px',
        lg: '6px',
        xl: '6px',
        '2xl': '14px',
        '3xl': '18px',
        card: '14px',
        pill: '160px',
      },
    },
  },
  plugins: [],
}
