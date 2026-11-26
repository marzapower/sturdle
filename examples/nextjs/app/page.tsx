export default function Home() {
  return (
    <main>
      <h1>Sturdle — Next.js example</h1>
      <p>
        By default a worker starts with this server (see <code>instrumentation.ts</code>); with{" "}
        <code>STURDLE_MODE=on-demand</code> there is none, and jobs run from ticks (see the README).
        Enqueue a job:
      </p>
      <pre>
        {`curl -X POST http://localhost:3000/api/enqueue \\
  -H 'content-type: application/json' \\
  -d '{"to":"someone@example.com","subject":"Hello"}'`}
      </pre>
      <p>Then watch the server log: the job runs shortly after the response.</p>
    </main>
  );
}
