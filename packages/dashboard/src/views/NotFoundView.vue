<template>
  <main class="grid min-h-dvh place-items-center px-4 text-center">
    <div>
      <h1 class="text-lg font-semibold">Página não encontrada</h1>
      <p class="text-muted-foreground mt-1 text-sm">Esse endereço não existe no painel.</p>
      <RouterLink :to="{ name: 'overview' }" class="text-primary mt-4 inline-block text-sm underline-offset-4 hover:underline">
        Ir para a visão geral
      </RouterLink>
    </div>
  </main>
</template>
