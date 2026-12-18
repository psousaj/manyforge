<script setup lang="ts">
import { LoaderCircleIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import BrandMark from "@/components/BrandMark.vue";
import FormField from "@/components/FormField.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { loginSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { loginFailureMessage } from "@/lib/login";
import { safeRedirect } from "@/lib/redirect";
import { useSessionStore } from "@/stores/session";

const session = useSessionStore();
const router = useRouter();
const route = useRoute();
const failure = ref<string | null>(null);

const { defineField, handleSubmit, errors, isSubmitting, resetField } = useForm({
  validationSchema: zodForm(loginSchema),
  initialValues: { password: "" },
});
const [password, passwordAttrs] = defineField("password");

const submit = handleSubmit(async ({ password: value }) => {
  failure.value = null;
  try {
    await session.login(value);
    resetField("password", { value: "" });
    await router.replace(safeRedirect(route.query.redirect));
  } catch (error) {
    resetField("password", { value: "" });
    failure.value = loginFailureMessage(error);
  }
});
</script>

<template>
  <main class="grid min-h-dvh place-items-center px-4">
    <div class="w-full max-w-sm">
      <div class="mb-6 flex items-center gap-2.5">
        <BrandMark />
        <h1 class="text-lg font-semibold tracking-tight">ManyForge</h1>
      </div>
      <form class="bg-card grid gap-4 rounded-lg border p-5 shadow-xs" novalidate @submit="submit">
        <div>
          <h2 class="font-semibold">Entrar no painel</h2>
          <p class="text-muted-foreground text-sm">Use a senha do operador, a mesma da autorização do MCP.</p>
        </div>
        <FormField id="password" v-slot="{ describedby, invalid }" label="Senha" :error="errors.password">
          <Input
            id="password"
            v-model="password"
            v-bind="passwordAttrs"
            type="password"
            autocomplete="current-password"
            autofocus
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedby"
          />
        </FormField>
        <p v-if="failure" role="alert" class="border-destructive/40 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {{ failure }}
        </p>
        <Button type="submit" :disabled="isSubmitting">
          <LoaderCircleIcon v-if="isSubmitting" class="animate-spin" aria-hidden="true" />
          Entrar
        </Button>
      </form>
    </div>
  </main>
</template>
