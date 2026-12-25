package main

import (
	"fmt"
	"strings"
	"unicode"
)

// lang is "ko", "en", "es", or "" for not chosen (detect it).
type lang string

const (
	ko lang = "ko"
	en lang = "en"
	es lang = "es"
)

func (l lang) name() string {
	return map[lang]string{ko: "Korean", en: "English", es: "Spanish"}[l]
}

func parseLang(s string) (lang, error) {
	switch l := lang(strings.ToLower(s)); l {
	case ko, en, es, "":
		return l, nil
	case "auto":
		return "", nil
	}
	return "", fmt.Errorf("unknown language %q (ko, en or es)", s)
}

// pair is the direction of one translation; both are set.
type pair struct{ from, to lang }

// direction settles what to translate from and to. from and to are what the
// user chose ("" = auto). Hangul is unmistakable, so it wins over the choice:
// with Spanish → Korean chosen, typing Korean gives Spanish, and the other way
// round. English and Spanish share an alphabet, so between them the choice
// wins, and text is only taken for Spanish by itself when that is clear.
func direction(text string, from, to lang) pair {
	if detectKorean(text) && !(to == ko && hangulShare(text) < 0.5) {
		switch {
		case to != "" && to != ko:
			return pair{ko, to}
		case from != "" && from != ko:
			return pair{ko, from}
		}
		return pair{ko, en}
	}
	if from == ko { // the pair the other way round
		if to == "" || to == ko {
			to = detectLatin(text)
		}
		return pair{to, ko}
	}
	if from == "" {
		switch to {
		case en:
			from = es
		case es:
			from = en
		default:
			from = detectLatin(text)
		}
	}
	if to == "" || to == from {
		to = ko
		if from == es {
			to = en
		}
	}
	return pair{from, to}
}

// Spanish words that are not English ones, without accents (people leave them
// out). One is enough; of the weak ones, also found in English text (la, de,
// el in names), it takes two.
var spanish = wordSet(`hola gracias buenos buenas dias noches tardes que quien quienes cuando donde porque cual cuanto cuanta cuantos
esta estas esto estos estoy estamos estan estaba ese eso esos esa eres somos fue estar tengo tienes tiene
tenemos tienen hace haces hago hacer voy vas vamos quiero quieres quiere puedo puedes puede poder sabes creo
dijo digo decir mucho mucha muchos muchas muy poco nadie nunca siempre tambien tampoco ahora hoy ayer despues
aqui alli ahi asi pero aunque unos unas del mis tus sus ella ellos ellas usted ustedes nosotros mejor peor
bueno buena malo bien menos toda todos todas algo alguien otro otra cada trabajo tiempo gente mujer nino amor
corazon verdad claro oye venga perdon siento gusta gustan encanta falta parece hasta desde entre sobre hacia
segun dormir hablar hijo hija hermano hermana abuela ciudad dinero perro gato comida cerveza cabron pendejo
mierda joder chido guay wey igual echar ganas pues entonces quizas ojala vamonos hermosa hermoso lindo feliz
cumpleanos semana lunes martes miercoles jueves viernes sabado domingo enero febrero junio julio agosto
octubre noviembre diciembre tres cuatro cinco seis siete ocho nueve diez cien primero segundo nuevo nueva
viejo vieja grande pequeno pequena mismo misma mismos hecho dicho visto podria seria habia fueron fuiste tenia
queria gustaria necesito necesita necesitas pienso piensas piensa llamo vivir vivo salir llegar llegue pasar
paso pasa pasado dejar deja dejame espera esperar ayuda ayudame lugar puerta calle coche carro libro escuela
cama ventana cabeza manos ojos cara sangre muerte guerra mundo pais noche dia tarde hambre frio calor lluvia
luna estrella cielo tierra fuego rojo azul verde blanco amarillo hermanos hijos novio novia esposa esposo
marido amiga amigas ninos nina chico chica muchacho muchacha jefe reina rey loca tonto tonta triste enojado
cansado cansada enfermo listo lista rico rica barato caro facil dificil importante posible verdadero juntos
sola ninguno ninguna cualquier ademas sino apenas casi luego temprano siquiera encima debajo dentro fuera
cerca lejos delante detras durante mientras parecer conocer conozco conoces recuerdo recuerdas olvidar olvide
perder perdi ganar jugar escribir escuchar escucha mirar buscar encontrar comprar vender pagar trabajar
estudiar aprender ensenar caminar correr volver vuelve vuelvo empezar empieza terminar abrir cerrar traer trae
llevar lleva poner pongo dar doy damos tomar beber cocinar desayuno almuerzo cena manzana leche queso pollo
carne pescado huevo madrugada sobremesa estrenar ahorita chulo verguenza caliente cuidado suerte mentira
quedate callate callense basta`)
var spanishWeak = wordSet(`la el de en un se te lo le y o me no los con por mi tu su si es al era ser les mala vale mira casa agua madre
padre vida tio tia una mas este hay adios antes comer como favor hombre manana nada nos para saber soy todo
uno ya yo da solo`)

// Frequent English words: they outvote Spanish look-alikes.
var english = wordSet(`the a an and is are was were be been to of in on at it its this that these those i you he she we they
my your his her our their what who why how when where do does did have has had not don't i'm it's you're can can't
will would could should with for from but or if so just like about there here get got go going know want think`)

func wordSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(s) {
		m[w] = true
	}
	return m
}

var unaccent = strings.NewReplacer("á", "a", "é", "e", "í", "i", "ó", "o", "ú", "u", "ü", "u", "ñ", "n", "’", "'")

// detectLatin tells English from Spanish: Spanish only if something clearly says so.
func detectLatin(text string) lang {
	text = strings.ToLower(text)
	if strings.ContainsAny(text, "¿¡") {
		return es
	}
	strong, eng, weakSeen := 0, 0, map[string]bool{} // "la la land" is one la
	for _, w := range strings.FieldsFunc(text, func(r rune) bool { return !unicode.IsLetter(r) && r != '\'' && r != '’' }) {
		plain := unaccent.Replace(w)
		switch {
		case strings.ContainsAny(w, "ñáíóú"):
			strong++ // not é: English has café, fiancé
		case english[plain]:
			eng++
		case spanishWeak[plain]:
			weakSeen[plain] = true
		case spanish[plain]:
			strong++
		}
	}
	weak := len(weakSeen)
	if s := strong + weak; (strong > 0 || weak > 1) && s > eng {
		return es
	}
	return en
}
