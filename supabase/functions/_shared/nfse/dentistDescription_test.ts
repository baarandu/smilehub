import { assertEquals } from "@std/assert";
import { dentistDescription } from "./dentistDescription.ts";

Deno.test("descrição com o dentista: Dra./Dr. pelo gênero do cadastro; sem gênero, só o nome", () => {
  assertEquals(dentistDescription({ full_name: "Bárbara Queiroz", gender: "female" }),
    "Atendimento odontológico realizado por Dra. Bárbara Queiroz");
  assertEquals(dentistDescription({ full_name: "Vitor Castelo Branco", gender: "male" }),
    "Atendimento odontológico realizado por Dr. Vitor Castelo Branco");
  assertEquals(dentistDescription({ full_name: "Alex Souza", gender: null }),
    "Atendimento odontológico realizado por Alex Souza");
  assertEquals(dentistDescription({ full_name: "Alex Souza", gender: "outro" }),
    "Atendimento odontológico realizado por Alex Souza");
});

Deno.test("descrição com o dentista: nome com espaços/controle é limpo; nome vazio ou ausente → null", () => {
  assertEquals(dentistDescription({ full_name: "  Ana\u0007  Lima ", gender: "female" }),
    "Atendimento odontológico realizado por Dra. Ana Lima");
  assertEquals(dentistDescription({ full_name: "   ", gender: "female" }), null);
  assertEquals(dentistDescription({ full_name: null, gender: "male" }), null);
  assertEquals(dentistDescription(null), null);
});
