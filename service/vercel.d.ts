/** The api/ handlers only use these types; Vercel supplies the real ones when it builds them. */
declare module '@vercel/node' {
  export type VercelRequest = any;
  export type VercelResponse = any;
}
