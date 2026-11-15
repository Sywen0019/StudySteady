// Browsers and Node fetch reject certain port numbers even when the OS allocates them.
export async function listenForHttp(app) {
  for (;;) {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
      await response.arrayBuffer();
      return server;
    } catch (error) {
      await new Promise((resolve) => server.close(resolve));
      if (error.cause?.message !== "bad port") throw error;
    }
  }
}
