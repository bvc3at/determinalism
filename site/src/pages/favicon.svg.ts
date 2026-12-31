import source from "../../../docs/assets/alan.svg?raw";

export const GET = () => new Response(source, { headers: { "Content-Type": "image/svg+xml" } });
