export default function NotFound() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-black px-6 text-center text-white">
      <div>
        <h1 className="text-2xl font-bold">Halaman tidak ditemukan</h1>
        <a className="mt-4 inline-block rounded-full bg-[#0084ff] px-5 py-2.5 font-semibold" href="./">
          Kembali ke VuCall
        </a>
      </div>
    </main>
  )
}
